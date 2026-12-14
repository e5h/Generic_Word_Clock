/*==============================================================================
 *==============================================================================
 * NAME:
 *      networking.c
 *
 * PURPOSE:
 *      Event-driven on-demand AP+STA Wi-Fi manager, UDP :53 Captive DNS
 *      responder, mDNS ("word-clock.local"), live STA credential probe with
 *      60-second AP holdover, 15-minute portal idle auto-close, and async SNTP
 *      with transient background wake/shutdown.
 *
 * DEPENDENCIES:
 *      networking.h
 *      clock_events.h
 *      portal_http.h
 *      shell_config.h
 *
 *==============================================================================
 * (C) Andrew Bright 2024-2026, github.com/e5h
 *==============================================================================
 *=============================================================================*/

/*=============================================================================*/
/*][ Include Files ][==========================================================*/
/*=============================================================================*/

#include "networking.h"

#include <stdlib.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <unistd.h>

#include "clock_events.h"
#include "portal_http.h"
#include "shell_config.h"

#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_netif.h"
#include "esp_sntp.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "lwip/ip4_addr.h"
#include "lwip/sockets.h"
#include "mdns.h"

/*=============================================================================*/
/*][ LOCAL : Constants and Types ][============================================*/
/*=============================================================================*/

#define LOG_TAG                         "networking"

#define NET_CTRL_QUEUE_DEPTH            (16)
#define NET_CTRL_TASK_STACK_BYTES       (6144)
#define NET_CTRL_TASK_PRIO              (4)

#define CAPTIVE_DNS_PORT                (53)
#define CAPTIVE_DNS_TASK_STACK_BYTES    (3072)
#define CAPTIVE_DNS_TASK_PRIO           (3)
#define CAPTIVE_DNS_MAX_PKT_BYTES       (512)

#define NET_STA_MAX_RETRIES             (3u)
#define NET_RAW_SCAN_CAP                (24u)
#define NET_PROBE_TIMEOUT_MS            (12000u)

#define NET_AP_HOLDOVER_US              (60ULL * 1000000ULL)
#define NET_PORTAL_IDLE_TIMEOUT_US      (15ULL * 60ULL * 1000000ULL)
#define NET_TRANSIENT_NTP_SHUTDOWN_US   (100ULL * 1000ULL)
#define NET_TRANSIENT_NTP_TIMEOUT_US    (25ULL * 1000000ULL)

#define STA_PROBE_BIT_GOT_IP            (1u << 0)
#define STA_PROBE_BIT_FAIL              (1u << 1)

typedef enum {
    NET_CMD_SET_PORTAL          = 0,
    NET_CMD_REQUEST_NTP_SYNC    = 1,
    NET_CMD_EVT_STA_START       = 2,
    NET_CMD_EVT_STA_DISCONNECTED= 3,
    NET_CMD_EVT_STA_GOT_IP      = 4,
    NET_CMD_EVT_NTP_SYNCED      = 5,
    NET_CMD_TIMER_STA_RETRY     = 6,
    NET_CMD_TIMER_AP_HOLDOVER   = 7,
    NET_CMD_TIMER_PORTAL_IDLE   = 8,
    NET_CMD_TIMER_NTP_SHUTDOWN  = 9,
    NET_CMD_TIMER_NTP_TIMEOUT   = 10,
} NET_CTRL_CMD_TYPE_E;

typedef struct {
    NET_CTRL_CMD_TYPE_E type_e;
    BOOL                enabled_b;
    BOOL                force_ap_b;
    UINT8               reason_u8;
    CHAR                ip_c[16];
} NET_CTRL_CMD_T;

/*=============================================================================*/
/*][ LOCAL : Variables ][======================================================*/
/*=============================================================================*/

static BOOL                 net_initialized_b           = FALSE;
static esp_netif_t*         p_sta_netif_s               = NULL;
static esp_netif_t*         p_ap_netif_s                = NULL;

static SemaphoreHandle_t    net_mutex_s                 = NULL;
static QueueHandle_t        net_cmd_queue_s             = NULL;
static TaskHandle_t         net_ctrl_task_s             = NULL;
static EventGroupHandle_t   sta_probe_eg_s              = NULL;

static esp_timer_handle_t   timer_sta_retry_s           = NULL;
static esp_timer_handle_t   timer_ap_holdover_s         = NULL;
static esp_timer_handle_t   timer_portal_idle_s         = NULL;
static esp_timer_handle_t   timer_ntp_shutdown_s        = NULL;
static esp_timer_handle_t   timer_ntp_timeout_s         = NULL;

static BOOL                 wifi_driver_inited_b        = FALSE;
static BOOL                 radio_started_b             = FALSE;
static volatile BOOL        portal_active_b             = FALSE;
static BOOL                 net_shutting_down_b         = FALSE;
static BOOL                 transient_ntp_b             = FALSE;
static BOOL                 sta_want_connect_b          = FALSE;
static BOOL                 sta_connecting_b            = FALSE;
static BOOL                 sta_connected_b             = FALSE;
static volatile BOOL        ap_active_b                 = FALSE;
static BOOL                 mdns_active_b               = FALSE;
static BOOL                 sntp_active_b               = FALSE;
static UINT8                sta_retry_count_u8          = 0u;
static CLOCK_WIFI_MODE_E    current_wifi_mode_e         = CLOCK_WIFI_OFF;
static CHAR                 sta_ip_c[16]                = {0};
static CHAR                 active_ntp_server_c[64]     = {0};

static volatile BOOL        suppress_disconnect_evt_b   = FALSE;
static volatile BOOL        sta_probe_in_progress_b     = FALSE;
static volatile UINT8       sta_probe_fail_reason_u8    = 0u;
static CHAR                 sta_probe_ip_c[16]          = {0};
static portMUX_TYPE         probe_spinlock_s            = portMUX_INITIALIZER_UNLOCKED;

static volatile BOOL        dns_running_b               = FALSE;
static BOOL                 dns_task_spawned_b          = FALSE;
static int                  dns_sock_fd_i32             = -1;
static TaskHandle_t         dns_task_s                  = NULL;
static SemaphoreHandle_t    dns_done_sem_s              = NULL;

/*=============================================================================*/
/*][ LOCAL : Captive DNS Responder (UDP :53) ][================================*/
/*=============================================================================*/

static size_t parse_dns_first_question_end(const UINT8* p_pkt_u8, size_t pkt_len, UINT16* p_out_qtype_u16)
{
    if (pkt_len < 17u)
    {
        return 0u;
    }

    size_t pos = 12u;
    while (pos < pkt_len)
    {
        UINT8 label_len_u8 = p_pkt_u8[pos];
        if (label_len_u8 == 0u)
        {
            pos += 1u;
            break;
        }
        if ((label_len_u8 & 0xC0u) == 0xC0u)
        {
            if ((pos + 2u) > pkt_len)
            {
                return 0u;
            }
            pos += 2u;
            break;
        }
        if (label_len_u8 > 63u || (pos + 1u + (size_t)label_len_u8) >= pkt_len)
        {
            return 0u;
        }
        pos += 1u + (size_t)label_len_u8;
    }

    if ((pos + 4u) > pkt_len)
    {
        return 0u;
    }

    if (p_out_qtype_u16 != NULL)
    {
        *p_out_qtype_u16 = (UINT16)(((UINT16)p_pkt_u8[pos] << 8) | (UINT16)p_pkt_u8[pos + 1u]);
    }

    return pos + 4u;
}

static void task_captive_dns(void* p_arg)
{
    (void)p_arg;

    UINT8 rx_buf_u8[CAPTIVE_DNS_MAX_PKT_BYTES];
    UINT8 tx_buf_u8[CAPTIVE_DNS_MAX_PKT_BYTES + 16];

    while (dns_running_b == TRUE && dns_sock_fd_i32 >= 0)
    {
        struct sockaddr_in client_addr_s = {0};
        socklen_t addr_len = sizeof(client_addr_s);

        ssize_t rx_len = recvfrom(
            dns_sock_fd_i32,
            rx_buf_u8,
            sizeof(rx_buf_u8),
            0,
            (struct sockaddr*)&client_addr_s,
            &addr_len
        );

        if (rx_len < 17)
        {
            continue;
        }

        UINT16 flags_u16   = (UINT16)(((UINT16)rx_buf_u8[2] << 8) | (UINT16)rx_buf_u8[3]);
        UINT16 qdcount_u16 = (UINT16)(((UINT16)rx_buf_u8[4] << 8) | (UINT16)rx_buf_u8[5]);
        if ((flags_u16 & 0x8000u) != 0u || qdcount_u16 == 0u)
        {
            continue;
        }

        UINT16 qtype_u16 = 0u;
        size_t q_end = parse_dns_first_question_end(rx_buf_u8, (size_t)rx_len, &qtype_u16);
        if (q_end == 0u || q_end > CAPTIVE_DNS_MAX_PKT_BYTES)
        {
            continue;
        }

        BOOL answer_ipv4_b = (qtype_u16 == 1u || qtype_u16 == 255u) ? TRUE : FALSE;

        /* Header: copy transaction ID, set QR=1, AA=1, RD=copied, RA=1, RCODE=0. */
        memset(tx_buf_u8, 0, 12u);
        tx_buf_u8[0] = rx_buf_u8[0];
        tx_buf_u8[1] = rx_buf_u8[1];
        tx_buf_u8[2] = (UINT8)(0x84u | (rx_buf_u8[2] & 0x01u));
        tx_buf_u8[3] = 0x80u;
        tx_buf_u8[4] = 0x00u;
        tx_buf_u8[5] = 0x01u;   /* QDCOUNT = 1 */
        tx_buf_u8[6] = 0x00u;
        tx_buf_u8[7] = (answer_ipv4_b == TRUE) ? 0x01u : 0x00u;

        size_t q_section_len = q_end - 12u;
        memcpy(tx_buf_u8 + 12u, rx_buf_u8 + 12u, q_section_len);
        size_t tx_len = 12u + q_section_len;

        if (answer_ipv4_b == TRUE)
        {
            static const UINT8 k_dns_answer_a_u8[16] = {
                0xC0u, 0x0Cu,               /* Name pointer -> offset 12 */
                0x00u, 0x01u,               /* TYPE = A (1)              */
                0x00u, 0x01u,               /* CLASS = IN (1)            */
                0x00u, 0x00u, 0x00u, 0x3Cu, /* TTL = 60 seconds          */
                0x00u, 0x04u,               /* RDLENGTH = 4              */
                192u, 168u, 4u, 1u          /* 192.168.4.1               */
            };
            memcpy(tx_buf_u8 + tx_len, k_dns_answer_a_u8, sizeof(k_dns_answer_a_u8));
            tx_len += sizeof(k_dns_answer_a_u8);
        }

        (void)sendto(
            dns_sock_fd_i32,
            tx_buf_u8,
            tx_len,
            0,
            (const struct sockaddr*)&client_addr_s,
            addr_len
        );
    }

    dns_task_s = NULL;
    if (dns_done_sem_s != NULL)
    {
        xSemaphoreGive(dns_done_sem_s);
    }
    vTaskDelete(NULL);
}

static void captive_dns_start(void)
{
    if (dns_running_b == TRUE)
    {
        return;
    }

    int sock_fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_IP);
    if (sock_fd < 0)
    {
        ESP_LOGE(LOG_TAG, "Failed to open captive DNS socket.");
        return;
    }

    int reuse_i32 = 1;
    (void)setsockopt(sock_fd, SOL_SOCKET, SO_REUSEADDR, &reuse_i32, sizeof(reuse_i32));

    struct timeval tv_s = {
        .tv_sec  = 0,
        .tv_usec = 250000,
    };
    (void)setsockopt(sock_fd, SOL_SOCKET, SO_RCVTIMEO, &tv_s, sizeof(tv_s));

    struct sockaddr_in bind_addr_s = {0};
    bind_addr_s.sin_family      = AF_INET;
    bind_addr_s.sin_addr.s_addr = htonl(INADDR_ANY);
    bind_addr_s.sin_port        = htons(CAPTIVE_DNS_PORT);

    if (bind(sock_fd, (const struct sockaddr*)&bind_addr_s, sizeof(bind_addr_s)) < 0)
    {
        ESP_LOGE(LOG_TAG, "Failed to bind captive DNS port 53.");
        close(sock_fd);
        return;
    }

    if (dns_done_sem_s != NULL)
    {
        (void)xSemaphoreTake(dns_done_sem_s, 0);
    }

    dns_sock_fd_i32 = sock_fd;
    dns_running_b   = TRUE;

    if (xTaskCreate(
            &task_captive_dns,
            "wc_dns",
            CAPTIVE_DNS_TASK_STACK_BYTES,
            NULL,
            CAPTIVE_DNS_TASK_PRIO,
            &dns_task_s
        ) != pdPASS)
    {
        dns_running_b = FALSE;
        close(dns_sock_fd_i32);
        dns_sock_fd_i32 = -1;
        dns_task_s = NULL;
        ESP_LOGE(LOG_TAG, "Failed to spawn captive DNS task.");
        return;
    }

    dns_task_spawned_b = TRUE;
    ESP_LOGI(LOG_TAG, "Captive DNS responder listening on UDP :53 -> %s", NETWORKING_AP_IP_STR);
}

static void captive_dns_stop(void)
{
    if (dns_task_spawned_b == FALSE && dns_sock_fd_i32 < 0)
    {
        dns_running_b = FALSE;
        return;
    }

    dns_running_b = FALSE;
    if (dns_task_spawned_b == TRUE && dns_done_sem_s != NULL)
    {
        /* Bounded by the UDP socket's 250 ms SO_RCVTIMEO; guarantees task_captive_dns
         * has exited recvfrom/sendto before dns_sock_fd_i32 is closed. */
        (void)xSemaphoreTake(dns_done_sem_s, portMAX_DELAY);
        dns_task_spawned_b = FALSE;
    }

    if (dns_sock_fd_i32 >= 0)
    {
        close(dns_sock_fd_i32);
        dns_sock_fd_i32 = -1;
    }
}

/*=============================================================================*/
/*][ LOCAL : mDNS & SNTP Helpers ][============================================*/
/*=============================================================================*/

static void start_or_update_mdns(const CHAR* p_hostname_c)
{
    const CHAR* p_host_c = (p_hostname_c != NULL && p_hostname_c[0] != '\0')
        ? p_hostname_c
        : SHELL_DEFAULT_HOSTNAME;

    if (mdns_active_b == FALSE)
    {
        if (mdns_init() != ESP_OK)
        {
            ESP_LOGW(LOG_TAG, "mdns_init failed.");
            return;
        }
        mdns_active_b = TRUE;
        (void)mdns_hostname_set(p_host_c);
        (void)mdns_instance_name_set("Generic Word Clock");
        (void)mdns_service_add(NULL, "_http", "_tcp", 80, NULL, 0);
        ESP_LOGI(LOG_TAG, "mDNS started: http://%s.local", p_host_c);
    }
    else
    {
        (void)mdns_hostname_set(p_host_c);
    }
}

static void stop_mdns_service(void)
{
    if (mdns_active_b == TRUE)
    {
        mdns_free();
        mdns_active_b = FALSE;
    }
}

static void post_ctrl_cmd_nonblocking(const NET_CTRL_CMD_T* p_cmd_s)
{
    if (net_cmd_queue_s != NULL && p_cmd_s != NULL)
    {
        (void)xQueueSend(net_cmd_queue_s, p_cmd_s, 0);
    }
}

static void sntp_time_sync_callback(struct timeval* p_tv_s)
{
    if (p_tv_s != NULL)
    {
        CLOCK_EVENT_T evt_s = {0};
        evt_s.type_e                                = CLOCK_EVT_TIME_SYNC;
        evt_s.data_u.time_sync_s.epoch_i64          = (INT64)p_tv_s->tv_sec;
        evt_s.data_u.time_sync_s.update_rtc_b       = TRUE;
        evt_s.data_u.time_sync_s.use_local_ymdhms_b = FALSE;
        (void)CLOCK_ENGINE_post_event(&evt_s, 0);
    }

    NET_CTRL_CMD_T cmd_s = {0};
    cmd_s.type_e = NET_CMD_EVT_NTP_SYNCED;
    post_ctrl_cmd_nonblocking(&cmd_s);
}

static void stop_sntp_service(void)
{
    if (sntp_active_b == TRUE || esp_sntp_enabled())
    {
        esp_sntp_stop();
    }
    sntp_active_b = FALSE;
}

static void start_or_restart_sntp_service(const CHAR* p_server_c)
{
    stop_sntp_service();

    const CHAR* p_src_c = (p_server_c != NULL && p_server_c[0] != '\0')
        ? p_server_c
        : SHELL_DEFAULT_NTP_SERVER;

    memset(active_ntp_server_c, 0, sizeof(active_ntp_server_c));
    strncpy(active_ntp_server_c, p_src_c, sizeof(active_ntp_server_c) - 1u);

    esp_sntp_setoperatingmode(ESP_SNTP_OPMODE_POLL);
    esp_sntp_setservername(0, active_ntp_server_c);
    esp_sntp_set_time_sync_notification_cb(&sntp_time_sync_callback);
    esp_sntp_init();
    sntp_active_b = TRUE;
}

/*=============================================================================*/
/*][ LOCAL : Timer & Event Callbacks (Strictly Non-Blocking) ][================*/
/*=============================================================================*/

static void stop_timer_quiet(esp_timer_handle_t timer_h)
{
    if (timer_h != NULL)
    {
        (void)esp_timer_stop(timer_h);
    }
}

static void arm_oneshot_timer(esp_timer_handle_t timer_h, UINT64 timeout_us_u64)
{
    if (timer_h != NULL)
    {
        (void)esp_timer_stop(timer_h);
        (void)esp_timer_start_once(timer_h, timeout_us_u64);
    }
}

static void timer_sta_retry_cb(void* p_arg)
{
    (void)p_arg;
    NET_CTRL_CMD_T cmd_s = { .type_e = NET_CMD_TIMER_STA_RETRY };
    post_ctrl_cmd_nonblocking(&cmd_s);
}

static void timer_ap_holdover_cb(void* p_arg)
{
    (void)p_arg;
    NET_CTRL_CMD_T cmd_s = { .type_e = NET_CMD_TIMER_AP_HOLDOVER };
    post_ctrl_cmd_nonblocking(&cmd_s);
}

static void timer_portal_idle_cb(void* p_arg)
{
    (void)p_arg;
    NET_CTRL_CMD_T cmd_s = { .type_e = NET_CMD_TIMER_PORTAL_IDLE };
    post_ctrl_cmd_nonblocking(&cmd_s);
}

static void timer_ntp_shutdown_cb(void* p_arg)
{
    (void)p_arg;
    NET_CTRL_CMD_T cmd_s = { .type_e = NET_CMD_TIMER_NTP_SHUTDOWN };
    post_ctrl_cmd_nonblocking(&cmd_s);
}

static void timer_ntp_timeout_cb(void* p_arg)
{
    (void)p_arg;
    NET_CTRL_CMD_T cmd_s = { .type_e = NET_CMD_TIMER_NTP_TIMEOUT };
    post_ctrl_cmd_nonblocking(&cmd_s);
}

static void wifi_ip_event_handler(
    void* p_arg,
    esp_event_base_t event_base,
    int32_t event_id,
    void* p_event_data
)
{
    (void)p_arg;

    if (event_base == WIFI_EVENT)
    {
        if (event_id == WIFI_EVENT_STA_START)
        {
            NET_CTRL_CMD_T cmd_s = { .type_e = NET_CMD_EVT_STA_START };
            post_ctrl_cmd_nonblocking(&cmd_s);
        }
        else if (event_id == WIFI_EVENT_STA_DISCONNECTED)
        {
            const wifi_event_sta_disconnected_t* p_disc_s =
                (const wifi_event_sta_disconnected_t*)p_event_data;
            UINT8 reason_u8 = (p_disc_s != NULL) ? p_disc_s->reason : 0u;

            if (suppress_disconnect_evt_b == TRUE)
            {
                return;
            }

            if (sta_probe_in_progress_b == TRUE)
            {
                if (reason_u8 != WIFI_REASON_ASSOC_LEAVE)
                {
                    sta_probe_fail_reason_u8 = reason_u8;
                    if (sta_probe_eg_s != NULL)
                    {
                        (void)xEventGroupSetBits(sta_probe_eg_s, STA_PROBE_BIT_FAIL);
                    }
                }
                return;
            }

            NET_CTRL_CMD_T cmd_s = {0};
            cmd_s.type_e    = NET_CMD_EVT_STA_DISCONNECTED;
            cmd_s.reason_u8 = reason_u8;
            post_ctrl_cmd_nonblocking(&cmd_s);
        }
    }
    else if (event_base == IP_EVENT && event_id == IP_EVENT_STA_GOT_IP)
    {
        const ip_event_got_ip_t* p_got_s = (const ip_event_got_ip_t*)p_event_data;
        NET_CTRL_CMD_T cmd_s = {0};
        cmd_s.type_e = NET_CMD_EVT_STA_GOT_IP;

        if (p_got_s != NULL)
        {
            (void)snprintf(cmd_s.ip_c, sizeof(cmd_s.ip_c), IPSTR, IP2STR(&p_got_s->ip_info.ip));
        }

        if (sta_probe_in_progress_b == TRUE)
        {
            portENTER_CRITICAL(&probe_spinlock_s);
            memcpy(sta_probe_ip_c, cmd_s.ip_c, sizeof(sta_probe_ip_c));
            portEXIT_CRITICAL(&probe_spinlock_s);

            if (sta_probe_eg_s != NULL)
            {
                (void)xEventGroupSetBits(sta_probe_eg_s, STA_PROBE_BIT_GOT_IP);
            }
            return;
        }

        post_ctrl_cmd_nonblocking(&cmd_s);
    }
}

/*=============================================================================*/
/*][ LOCAL : Radio & State Machine Helpers (Under net_mutex_s) ][==============*/
/*=============================================================================*/

static void publish_wifi_state_locked(CLOCK_WIFI_MODE_E mode_e)
{
    current_wifi_mode_e = mode_e;

    SHELL_CONFIG_T cfg_s = {0};
    SHELL_CONFIG_copy(&cfg_s);

    CLOCK_NET_STATE_T state_s = {0};
    state_s.mode_e                  = mode_e;
    state_s.sta_connected_b         = sta_connected_b;
    state_s.ap_active_b             = ap_active_b;
    state_s.portal_active_b         = portal_active_b;
    state_s.has_saved_credentials_b = (cfg_s.wifi_ssid_c[0] != '\0') ? TRUE : FALSE;
    state_s.jp1_mode_e              = cfg_s.jp1_mode_e;

    if (sta_connected_b == TRUE && sta_ip_c[0] != '\0')
    {
        strncpy(state_s.ip_c, sta_ip_c, sizeof(state_s.ip_c) - 1u);
    }
    else if (ap_active_b == TRUE)
    {
        strncpy(state_s.ip_c, NETWORKING_AP_IP_STR, sizeof(state_s.ip_c) - 1u);
    }

    if (cfg_s.wifi_ssid_c[0] != '\0')
    {
        strncpy(state_s.ssid_c, cfg_s.wifi_ssid_c, sizeof(state_s.ssid_c) - 1u);
    }
    else if (ap_active_b == TRUE)
    {
        strncpy(state_s.ssid_c, NETWORKING_AP_SSID, sizeof(state_s.ssid_c) - 1u);
    }

    CLOCK_EVENT_T evt_s = {0};
    evt_s.type_e              = CLOCK_EVT_WIFI_STATE;
    evt_s.data_u.wifi_state_s = state_s;
    (void)CLOCK_ENGINE_post_event(&evt_s, pdMS_TO_TICKS(50));
}

static STATUS_E ensure_wifi_driver_inited_locked(void)
{
    if (wifi_driver_inited_b == TRUE)
    {
        return STATUS_OK;
    }

    wifi_init_config_t wifi_cfg_s = WIFI_INIT_CONFIG_DEFAULT();
    esp_err_t init_err = esp_wifi_init(&wifi_cfg_s);
    if (init_err != ESP_OK)
    {
        ESP_LOGE(
            LOG_TAG,
            "esp_wifi_init failed (%s, free_heap=%u B).",
            esp_err_to_name(init_err),
            (unsigned)heap_caps_get_free_size(MALLOC_CAP_8BIT)
        );
        return STATUS_ERR;
    }

    esp_err_t stor_err = esp_wifi_set_storage(WIFI_STORAGE_RAM);
    if (stor_err != ESP_OK)
    {
        ESP_LOGW(LOG_TAG, "esp_wifi_set_storage(WIFI_STORAGE_RAM) returned %s.", esp_err_to_name(stor_err));
    }

    wifi_driver_inited_b = TRUE;
    ESP_LOGI(
        LOG_TAG,
        "Wi-Fi driver ready, radio OFF by default (free_heap=%u B).",
        (unsigned)heap_caps_get_free_size(MALLOC_CAP_8BIT)
    );
    return STATUS_OK;
}

static void apply_ap_config_locked(void)
{
    if (wifi_driver_inited_b == FALSE)
    {
        return;
    }

    wifi_config_t ap_cfg_s = {0};
    strncpy((char*)ap_cfg_s.ap.ssid, NETWORKING_AP_SSID, sizeof(ap_cfg_s.ap.ssid) - 1u);
    ap_cfg_s.ap.ssid_len       = (uint8_t)strlen(NETWORKING_AP_SSID);
    ap_cfg_s.ap.channel        = 1u;
    ap_cfg_s.ap.authmode       = WIFI_AUTH_OPEN;
    ap_cfg_s.ap.max_connection = 4u;
    ap_cfg_s.ap.beacon_interval= 100u;

    (void)esp_wifi_set_config(WIFI_IF_AP, &ap_cfg_s);
}

static void apply_sta_config_locked(const CHAR* p_ssid_c, const CHAR* p_pass_c)
{
    if (wifi_driver_inited_b == FALSE)
    {
        return;
    }

    wifi_config_t sta_cfg_s = {0};
    if (p_ssid_c != NULL && p_ssid_c[0] != '\0')
    {
        strncpy((char*)sta_cfg_s.sta.ssid, p_ssid_c, sizeof(sta_cfg_s.sta.ssid) - 1u);
        if (p_pass_c != NULL && p_pass_c[0] != '\0')
        {
            strncpy((char*)sta_cfg_s.sta.password, p_pass_c, sizeof(sta_cfg_s.sta.password) - 1u);
            sta_cfg_s.sta.threshold.authmode = WIFI_AUTH_WPA_PSK;
        }
        else
        {
            sta_cfg_s.sta.threshold.authmode = WIFI_AUTH_OPEN;
        }
        sta_cfg_s.sta.pmf_cfg.capable  = true;
        sta_cfg_s.sta.pmf_cfg.required = false;
    }

    (void)esp_wifi_set_config(WIFI_IF_STA, &sta_cfg_s);
}

static void ensure_radio_started_locked(void)
{
    if (ensure_wifi_driver_inited_locked() < STATUS_OK)
    {
        return;
    }

    if (radio_started_b == FALSE)
    {
        if (esp_wifi_start() == ESP_OK)
        {
            radio_started_b = TRUE;
        }
    }
}

static void shutdown_all_networking_unlocked_dance(void)
{
    /* Phase 1 (under net_mutex_s): mark shutting down and wake any blocking STA probe. */
    stop_timer_quiet(timer_sta_retry_s);
    stop_timer_quiet(timer_ap_holdover_s);
    stop_timer_quiet(timer_portal_idle_s);
    stop_timer_quiet(timer_ntp_shutdown_s);
    stop_timer_quiet(timer_ntp_timeout_s);

    portal_active_b     = FALSE;
    net_shutting_down_b = TRUE;
    transient_ntp_b     = FALSE;
    sta_want_connect_b  = FALSE;
    sta_connecting_b    = FALSE;
    sta_connected_b     = FALSE;
    ap_active_b         = FALSE;
    sta_retry_count_u8  = 0u;
    memset(sta_ip_c, 0, sizeof(sta_ip_c));

    if (sta_probe_in_progress_b == TRUE && sta_probe_eg_s != NULL)
    {
        (void)xEventGroupSetBits(sta_probe_eg_s, STA_PROBE_BIT_FAIL);
    }

    /* Phase 2 (outside net_mutex_s): stop DNS and HTTP server without AB-BA deadlock. */
    xSemaphoreGive(net_mutex_s);

    captive_dns_stop();
    (void)PORTAL_HTTP_stop();

    /* Phase 3 (re-acquire net_mutex_s): tear down mDNS, SNTP, and Wi-Fi radio. */
    (void)xSemaphoreTake(net_mutex_s, portMAX_DELAY);

    stop_mdns_service();
    stop_sntp_service();

    /* Keep Wi-Fi driver initialized across radio shutdown: ESP-IDF v5.2 esp_wifi_deinit()
     * detaches boot-created p_sta_netif_s / p_ap_netif_s driver glue, whereas esp_wifi_stop()
     * powers down radio/PHY, frees dynamic buffers, and releases GPIO5 ADC2_CH0 cleanly. */
    if (radio_started_b == TRUE && wifi_driver_inited_b == TRUE)
    {
        suppress_disconnect_evt_b = TRUE;
        (void)esp_wifi_disconnect();
        (void)esp_wifi_stop();
        suppress_disconnect_evt_b = FALSE;
    }
    radio_started_b = FALSE;

    net_shutting_down_b = FALSE;
    publish_wifi_state_locked(CLOCK_WIFI_OFF);
    ESP_LOGI(
        LOG_TAG,
        "Wi-Fi radio and portal shut down cleanly (CLOCK_WIFI_OFF, free_heap=%u B).",
        (unsigned)heap_caps_get_free_size(MALLOC_CAP_8BIT)
    );
}

static void enter_apsta_captive_portal_locked(const SHELL_CONFIG_T* p_cfg_s, CLOCK_WIFI_MODE_E mode_e)
{
    stop_timer_quiet(timer_sta_retry_s);
    stop_timer_quiet(timer_ap_holdover_s);
    stop_sntp_service();

    sta_want_connect_b = FALSE;
    sta_connecting_b   = FALSE;
    sta_connected_b    = FALSE;
    memset(sta_ip_c, 0, sizeof(sta_ip_c));

    if (ensure_wifi_driver_inited_locked() < STATUS_OK)
    {
        portal_active_b = FALSE;
        ap_active_b     = FALSE;
        stop_timer_quiet(timer_portal_idle_s);
        publish_wifi_state_locked(CLOCK_WIFI_ERROR);
        return;
    }

    if (radio_started_b == TRUE)
    {
        suppress_disconnect_evt_b = TRUE;
        (void)esp_wifi_disconnect();
        suppress_disconnect_evt_b = FALSE;
    }

    (void)esp_wifi_set_mode(WIFI_MODE_APSTA);
    apply_ap_config_locked();
    apply_sta_config_locked("", "");
    ensure_radio_started_locked();

    ap_active_b = TRUE;
    captive_dns_start();
    (void)PORTAL_HTTP_start();
    start_or_update_mdns(p_cfg_s->hostname_c);

    publish_wifi_state_locked(mode_e);
    ESP_LOGI(
        LOG_TAG,
        "AP+STA Captive Portal active (SSID='%s', IP=%s, mode=%d).",
        NETWORKING_AP_SSID,
        NETWORKING_AP_IP_STR,
        (int)mode_e
    );
}

static void start_portal_locked(BOOL force_ap_setup_b)
{
    stop_timer_quiet(timer_ntp_shutdown_s);
    stop_timer_quiet(timer_ntp_timeout_s);
    transient_ntp_b     = FALSE;
    net_shutting_down_b = FALSE;

    SHELL_CONFIG_T cfg_s = {0};
    SHELL_CONFIG_copy(&cfg_s);

    if (p_sta_netif_s != NULL)
    {
        (void)esp_netif_set_hostname(p_sta_netif_s, cfg_s.hostname_c);
    }
    if (p_ap_netif_s != NULL)
    {
        (void)esp_netif_set_hostname(p_ap_netif_s, cfg_s.hostname_c);
    }

    portal_active_b = TRUE;
    arm_oneshot_timer(timer_portal_idle_s, NET_PORTAL_IDLE_TIMEOUT_US);

    if (cfg_s.wifi_ssid_c[0] == '\0' || force_ap_setup_b == TRUE)
    {
        enter_apsta_captive_portal_locked(&cfg_s, CLOCK_WIFI_AP_PORTAL);
        return;
    }

    if (sta_connected_b == TRUE && radio_started_b == TRUE && wifi_driver_inited_b == TRUE)
    {
        (void)PORTAL_HTTP_start();
        start_or_update_mdns(cfg_s.hostname_c);
        start_or_restart_sntp_service(cfg_s.ntp_server_c);
        publish_wifi_state_locked(CLOCK_WIFI_CONNECTED);
        return;
    }

    stop_timer_quiet(timer_sta_retry_s);
    stop_timer_quiet(timer_ap_holdover_s);
    ap_active_b = FALSE;

    xSemaphoreGive(net_mutex_s);
    captive_dns_stop();
    (void)xSemaphoreTake(net_mutex_s, portMAX_DELAY);

    if (portal_active_b == FALSE || net_shutting_down_b == TRUE)
    {
        return;
    }

    if (ensure_wifi_driver_inited_locked() < STATUS_OK)
    {
        portal_active_b = FALSE;
        stop_timer_quiet(timer_portal_idle_s);
        publish_wifi_state_locked(CLOCK_WIFI_ERROR);
        return;
    }

    sta_retry_count_u8 = 0u;
    sta_want_connect_b = TRUE;
    sta_connected_b    = FALSE;
    memset(sta_ip_c, 0, sizeof(sta_ip_c));

    BOOL already_started_b = radio_started_b;
    (void)esp_wifi_set_mode(WIFI_MODE_STA);
    apply_sta_config_locked(cfg_s.wifi_ssid_c, cfg_s.wifi_pass_c);
    ensure_radio_started_locked();

    (void)PORTAL_HTTP_start();
    start_or_update_mdns(cfg_s.hostname_c);
    publish_wifi_state_locked(CLOCK_WIFI_CONNECTING);

    if (already_started_b == TRUE && radio_started_b == TRUE)
    {
        sta_connecting_b = TRUE;
        (void)esp_wifi_connect();
    }
}

static void start_transient_ntp_locked(void)
{
    SHELL_CONFIG_T cfg_s = {0};
    SHELL_CONFIG_copy(&cfg_s);

    if (portal_active_b == TRUE)
    {
        if (sta_connected_b == TRUE)
        {
            start_or_restart_sntp_service(cfg_s.ntp_server_c);
        }
        return;
    }

    if (cfg_s.wifi_ssid_c[0] == '\0')
    {
        ESP_LOGI(LOG_TAG, "Skipping transient NTP sync: no saved Wi-Fi credentials.");
        return;
    }

    if (transient_ntp_b == TRUE && radio_started_b == TRUE)
    {
        return;
    }

    if (p_sta_netif_s != NULL)
    {
        (void)esp_netif_set_hostname(p_sta_netif_s, cfg_s.hostname_c);
    }

    if (ensure_wifi_driver_inited_locked() < STATUS_OK)
    {
        return;
    }

    transient_ntp_b    = TRUE;
    portal_active_b    = FALSE;
    ap_active_b        = FALSE;
    sta_retry_count_u8 = 0u;
    sta_want_connect_b = TRUE;
    sta_connected_b    = FALSE;
    memset(sta_ip_c, 0, sizeof(sta_ip_c));

    arm_oneshot_timer(timer_ntp_timeout_s, NET_TRANSIENT_NTP_TIMEOUT_US);

    BOOL already_started_b = radio_started_b;
    (void)esp_wifi_set_mode(WIFI_MODE_STA);
    apply_sta_config_locked(cfg_s.wifi_ssid_c, cfg_s.wifi_pass_c);
    ensure_radio_started_locked();

    publish_wifi_state_locked(CLOCK_WIFI_CONNECTING);

    if (already_started_b == TRUE && radio_started_b == TRUE)
    {
        sta_connecting_b = TRUE;
        (void)esp_wifi_connect();
    }
}

static const CHAR* disconnect_reason_to_message(UINT8 reason_u8)
{
    switch (reason_u8)
    {
        case WIFI_REASON_NO_AP_FOUND:
            return "Network SSID not found in range.";

        case WIFI_REASON_AUTH_FAIL:
        case WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT:
        case WIFI_REASON_HANDSHAKE_TIMEOUT:
        case WIFI_REASON_MIC_FAILURE:
        case WIFI_REASON_ASSOC_FAIL:
        case WIFI_REASON_CONNECTION_FAIL:
            return "Authentication failed (check Wi-Fi password).";

        case WIFI_REASON_BEACON_TIMEOUT:
            return "Weak signal or beacon timeout.";

        default:
            return "Could not join Wi-Fi network.";
    }
}

static void handle_ctrl_command_locked(const NET_CTRL_CMD_T* p_cmd_s)
{
    switch (p_cmd_s->type_e)
    {
        case NET_CMD_SET_PORTAL:
            if (p_cmd_s->enabled_b == TRUE)
            {
                start_portal_locked(p_cmd_s->force_ap_b);
            }
            else
            {
                shutdown_all_networking_unlocked_dance();
            }
            break;

        case NET_CMD_REQUEST_NTP_SYNC:
            start_transient_ntp_locked();
            break;

        case NET_CMD_EVT_STA_START:
            if (wifi_driver_inited_b == TRUE && radio_started_b == TRUE && sta_want_connect_b == TRUE && sta_connected_b == FALSE)
            {
                sta_connecting_b = TRUE;
                (void)esp_wifi_connect();
            }
            break;

        case NET_CMD_EVT_STA_GOT_IP:
        {
            stop_timer_quiet(timer_sta_retry_s);
            sta_connecting_b   = FALSE;
            sta_connected_b    = TRUE;
            sta_retry_count_u8 = 0u;
            memset(sta_ip_c, 0, sizeof(sta_ip_c));
            strncpy(sta_ip_c, p_cmd_s->ip_c, sizeof(sta_ip_c) - 1u);

            SHELL_CONFIG_T cfg_s = {0};
            SHELL_CONFIG_copy(&cfg_s);
            start_or_restart_sntp_service(cfg_s.ntp_server_c);
            if (portal_active_b == TRUE)
            {
                start_or_update_mdns(cfg_s.hostname_c);
            }

            publish_wifi_state_locked(CLOCK_WIFI_CONNECTED);
            ESP_LOGI(LOG_TAG, "STA connected (IP=%s, portal=%d).", sta_ip_c, (int)portal_active_b);
            break;
        }

        case NET_CMD_EVT_STA_DISCONNECTED:
        {
            sta_connecting_b = FALSE;
            sta_connected_b  = FALSE;
            memset(sta_ip_c, 0, sizeof(sta_ip_c));

            if (wifi_driver_inited_b == FALSE || radio_started_b == FALSE || sta_want_connect_b == FALSE)
            {
                break;
            }

            if (sta_retry_count_u8 < NET_STA_MAX_RETRIES)
            {
                UINT64 backoff_us_u64 = (2ULL << sta_retry_count_u8) * 1000000ULL;
                sta_retry_count_u8++;
                publish_wifi_state_locked(CLOCK_WIFI_CONNECTING);
                ESP_LOGW(
                    LOG_TAG,
                    "STA disconnected (reason=%u); retry %u/%u in %u s.",
                    (unsigned)p_cmd_s->reason_u8,
                    (unsigned)sta_retry_count_u8,
                    (unsigned)NET_STA_MAX_RETRIES,
                    (unsigned)(backoff_us_u64 / 1000000ULL)
                );
                arm_oneshot_timer(timer_sta_retry_s, backoff_us_u64);
            }
            else if (portal_active_b == TRUE)
            {
                SHELL_CONFIG_T cfg_s = {0};
                SHELL_CONFIG_copy(&cfg_s);
                ESP_LOGW(LOG_TAG, "STA failed after %u retries; opening '%s' fallback AP.", (unsigned)NET_STA_MAX_RETRIES, NETWORKING_AP_SSID);
                enter_apsta_captive_portal_locked(&cfg_s, CLOCK_WIFI_ERROR);
            }
            else if (transient_ntp_b == TRUE)
            {
                ESP_LOGW(LOG_TAG, "Transient NTP Wi-Fi failed after %u retries; shutting radio off.", (unsigned)NET_STA_MAX_RETRIES);
                shutdown_all_networking_unlocked_dance();
            }
            break;
        }

        case NET_CMD_TIMER_STA_RETRY:
            if (wifi_driver_inited_b == TRUE && radio_started_b == TRUE && sta_want_connect_b == TRUE && sta_connected_b == FALSE && sta_probe_in_progress_b == FALSE)
            {
                sta_connecting_b = TRUE;
                (void)esp_wifi_connect();
            }
            break;

        case NET_CMD_TIMER_AP_HOLDOVER:
            if (portal_active_b == TRUE && ap_active_b == TRUE && sta_connected_b == TRUE && sta_probe_in_progress_b == FALSE)
            {
                ESP_LOGI(LOG_TAG, "60s AP holdover complete; dropping SoftAP and staying on STA (%s).", sta_ip_c);
                ap_active_b = FALSE;

                xSemaphoreGive(net_mutex_s);
                captive_dns_stop();
                (void)xSemaphoreTake(net_mutex_s, portMAX_DELAY);

                if (portal_active_b == TRUE && net_shutting_down_b == FALSE && sta_connected_b == TRUE && wifi_driver_inited_b == TRUE)
                {
                    (void)esp_wifi_set_mode(WIFI_MODE_STA);
                    publish_wifi_state_locked(CLOCK_WIFI_CONNECTED);
                }
            }
            break;

        case NET_CMD_TIMER_PORTAL_IDLE:
            if (portal_active_b == TRUE)
            {
                ESP_LOGI(LOG_TAG, "Portal idle for 15 minutes; shutting Wi-Fi off.");
                shutdown_all_networking_unlocked_dance();
            }
            break;

        case NET_CMD_EVT_NTP_SYNCED:
            ESP_LOGI(LOG_TAG, "SNTP time synchronized.");
            if (portal_active_b == FALSE && transient_ntp_b == TRUE)
            {
                stop_timer_quiet(timer_ntp_timeout_s);
                arm_oneshot_timer(timer_ntp_shutdown_s, NET_TRANSIENT_NTP_SHUTDOWN_US);
            }
            break;

        case NET_CMD_TIMER_NTP_SHUTDOWN:
        case NET_CMD_TIMER_NTP_TIMEOUT:
            if (portal_active_b == FALSE && transient_ntp_b == TRUE)
            {
                if (p_cmd_s->type_e == NET_CMD_TIMER_NTP_TIMEOUT)
                {
                    ESP_LOGW(LOG_TAG, "Transient NTP wake timed out (25s); shutting Wi-Fi off.");
                }
                shutdown_all_networking_unlocked_dance();
            }
            break;

        default:
            break;
    }
}

static void task_net_ctrl(void* p_arg)
{
    (void)p_arg;

    NET_CTRL_CMD_T cmd_s = {0};
    for (;;)
    {
        if (xQueueReceive(net_cmd_queue_s, &cmd_s, portMAX_DELAY) == pdTRUE)
        {
            if (xSemaphoreTake(net_mutex_s, portMAX_DELAY) == pdTRUE)
            {
                handle_ctrl_command_locked(&cmd_s);
                xSemaphoreGive(net_mutex_s);
            }
        }
    }
}

static void sort_scan_records_by_rssi(wifi_ap_record_t* p_recs_s, UINT16 count_u16)
{
    for (UINT16 i = 1u; i < count_u16; i++)
    {
        wifi_ap_record_t key_s = p_recs_s[i];
        INT32 j = (INT32)i - 1;
        while (j >= 0 && p_recs_s[j].rssi < key_s.rssi)
        {
            p_recs_s[j + 1] = p_recs_s[j];
            j--;
        }
        p_recs_s[j + 1] = key_s;
    }
}

/*=============================================================================*/
/*][ GLOBAL : Function Definitions ][==========================================*/
/*=============================================================================*/

STATUS_E NETWORKING_init(void)
{
    if (net_initialized_b == TRUE)
    {
        return STATUS_OK;
    }

    ESP_ERROR_CHECK(esp_netif_init());

    esp_err_t loop_err = esp_event_loop_create_default();
    if (loop_err != ESP_OK && loop_err != ESP_ERR_INVALID_STATE)
    {
        ESP_ERROR_CHECK(loop_err);
    }

    p_sta_netif_s = esp_netif_create_default_wifi_sta();
    p_ap_netif_s  = esp_netif_create_default_wifi_ap();
    configASSERT(p_sta_netif_s != NULL && p_ap_netif_s != NULL);

    esp_netif_ip_info_t ap_ip_s = {0};
    IP4_ADDR(&ap_ip_s.ip,      192, 168, 4, 1);
    IP4_ADDR(&ap_ip_s.gw,      192, 168, 4, 1);
    IP4_ADDR(&ap_ip_s.netmask, 255, 255, 255, 0);
    (void)esp_netif_dhcps_stop(p_ap_netif_s);
    (void)esp_netif_set_ip_info(p_ap_netif_s, &ap_ip_s);
    (void)esp_netif_dhcps_start(p_ap_netif_s);

    net_mutex_s     = xSemaphoreCreateMutex();
    sta_probe_eg_s  = xEventGroupCreate();
    dns_done_sem_s  = xSemaphoreCreateBinary();
    net_cmd_queue_s = xQueueCreate(NET_CTRL_QUEUE_DEPTH, sizeof(NET_CTRL_CMD_T));
    configASSERT(net_mutex_s != NULL && sta_probe_eg_s != NULL && dns_done_sem_s != NULL && net_cmd_queue_s != NULL);

    esp_timer_create_args_t retry_args_s = {0};
    retry_args_s.callback = &timer_sta_retry_cb;
    retry_args_s.name     = "wc_sta_rty";
    ESP_ERROR_CHECK(esp_timer_create(&retry_args_s, &timer_sta_retry_s));

    esp_timer_create_args_t hold_args_s = {0};
    hold_args_s.callback = &timer_ap_holdover_cb;
    hold_args_s.name     = "wc_ap_hold";
    ESP_ERROR_CHECK(esp_timer_create(&hold_args_s, &timer_ap_holdover_s));

    esp_timer_create_args_t idle_args_s = {0};
    idle_args_s.callback = &timer_portal_idle_cb;
    idle_args_s.name     = "wc_prt_idl";
    ESP_ERROR_CHECK(esp_timer_create(&idle_args_s, &timer_portal_idle_s));

    esp_timer_create_args_t ntp_off_args_s = {0};
    ntp_off_args_s.callback = &timer_ntp_shutdown_cb;
    ntp_off_args_s.name     = "wc_ntp_off";
    ESP_ERROR_CHECK(esp_timer_create(&ntp_off_args_s, &timer_ntp_shutdown_s));

    esp_timer_create_args_t ntp_tmo_args_s = {0};
    ntp_tmo_args_s.callback = &timer_ntp_timeout_cb;
    ntp_tmo_args_s.name     = "wc_ntp_tmo";
    ESP_ERROR_CHECK(esp_timer_create(&ntp_tmo_args_s, &timer_ntp_timeout_s));

    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, &wifi_ip_event_handler, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, &wifi_ip_event_handler, NULL));

    (void)ensure_wifi_driver_inited_locked();

    BaseType_t task_ok = xTaskCreate(
        &task_net_ctrl,
        "net_ctrl",
        NET_CTRL_TASK_STACK_BYTES,
        NULL,
        NET_CTRL_TASK_PRIO,
        &net_ctrl_task_s
    );
    configASSERT(task_ok == pdPASS);

    net_initialized_b = TRUE;
    ESP_LOGI(
        LOG_TAG,
        "Networking initialized (Wi-Fi driver ready, radio OFF by default, free_heap=%u B).",
        (unsigned)heap_caps_get_free_size(MALLOC_CAP_8BIT)
    );
    return STATUS_OK;
}

STATUS_E NETWORKING_set_portal(BOOL enabled_b, BOOL force_ap_setup_b)
{
    if (net_cmd_queue_s == NULL)
    {
        return STATUS_QUEUE_ERROR;
    }

    NET_CTRL_CMD_T cmd_s = {0};
    cmd_s.type_e     = NET_CMD_SET_PORTAL;
    cmd_s.enabled_b  = (enabled_b == TRUE) ? TRUE : FALSE;
    cmd_s.force_ap_b = (force_ap_setup_b == TRUE) ? TRUE : FALSE;

    return (xQueueSend(net_cmd_queue_s, &cmd_s, pdMS_TO_TICKS(100)) == pdTRUE)
        ? STATUS_OK
        : STATUS_QUEUE_ERROR;
}

STATUS_E NETWORKING_request_ntp_sync(void)
{
    if (net_cmd_queue_s == NULL)
    {
        return STATUS_QUEUE_ERROR;
    }

    NET_CTRL_CMD_T cmd_s = {0};
    cmd_s.type_e = NET_CMD_REQUEST_NTP_SYNC;

    return (xQueueSend(net_cmd_queue_s, &cmd_s, pdMS_TO_TICKS(100)) == pdTRUE)
        ? STATUS_OK
        : STATUS_QUEUE_ERROR;
}

void NETWORKING_notify_portal_activity(void)
{
    if (portal_active_b == TRUE && timer_portal_idle_s != NULL)
    {
        arm_oneshot_timer(timer_portal_idle_s, NET_PORTAL_IDLE_TIMEOUT_US);
    }
}

BOOL NETWORKING_is_ap_active(void)
{
    return ap_active_b;
}

STATUS_E NETWORKING_update_hostname(const CHAR* p_hostname_c)
{
    if (p_hostname_c == NULL || p_hostname_c[0] == '\0' || net_mutex_s == NULL)
    {
        return STATUS_ERR_PARAM;
    }

    if (xSemaphoreTake(net_mutex_s, pdMS_TO_TICKS(2000)) != pdTRUE)
    {
        return STATUS_ERR;
    }

    if (portal_active_b == FALSE || net_shutting_down_b == TRUE)
    {
        xSemaphoreGive(net_mutex_s);
        return STATUS_NO_CHANGE;
    }

    if (p_sta_netif_s != NULL)
    {
        (void)esp_netif_set_hostname(p_sta_netif_s, p_hostname_c);
    }
    if (p_ap_netif_s != NULL)
    {
        (void)esp_netif_set_hostname(p_ap_netif_s, p_hostname_c);
    }
    if (mdns_active_b == TRUE)
    {
        (void)mdns_hostname_set(p_hostname_c);
    }

    xSemaphoreGive(net_mutex_s);
    return STATUS_OK;
}

STATUS_E NETWORKING_scan_wifi(
    NETWORKING_SCAN_AP_T* p_out_aps_s,
    UINT16 max_aps_u16,
    UINT16* p_out_count_u16
)
{
    if (p_out_aps_s == NULL || max_aps_u16 == 0u || p_out_count_u16 == NULL || net_mutex_s == NULL)
    {
        return STATUS_ERR_PARAM;
    }

    *p_out_count_u16 = 0u;
    NETWORKING_notify_portal_activity();

    if (xSemaphoreTake(net_mutex_s, pdMS_TO_TICKS(10000)) != pdTRUE)
    {
        return STATUS_ERR;
    }

    if (portal_active_b == FALSE || net_shutting_down_b == TRUE || wifi_driver_inited_b == FALSE || radio_started_b == FALSE || sta_probe_in_progress_b == TRUE)
    {
        xSemaphoreGive(net_mutex_s);
        return STATUS_ERR;
    }

    stop_timer_quiet(timer_sta_retry_s);
    if (sta_connecting_b == TRUE && sta_connected_b == FALSE)
    {
        suppress_disconnect_evt_b = TRUE;
        (void)esp_wifi_disconnect();
        suppress_disconnect_evt_b = FALSE;
        sta_connecting_b = FALSE;
    }

    wifi_scan_config_t scan_cfg_s = {0};
    scan_cfg_s.show_hidden = false;

    esp_err_t scan_err = esp_wifi_scan_start(&scan_cfg_s, true);
    if (scan_err != ESP_OK)
    {
        xSemaphoreGive(net_mutex_s);
        ESP_LOGW(LOG_TAG, "Wi-Fi scan failed (%s).", esp_err_to_name(scan_err));
        return STATUS_ERR;
    }

    UINT16 raw_count_u16 = NET_RAW_SCAN_CAP;
    wifi_ap_record_t* p_raw_s = (wifi_ap_record_t*)calloc(NET_RAW_SCAN_CAP, sizeof(wifi_ap_record_t));
    if (p_raw_s == NULL)
    {
        (void)esp_wifi_clear_ap_list();
        xSemaphoreGive(net_mutex_s);
        return STATUS_ERR;
    }

    esp_err_t rec_err = esp_wifi_scan_get_ap_records(&raw_count_u16, p_raw_s);
    xSemaphoreGive(net_mutex_s);

    if (rec_err != ESP_OK)
    {
        free(p_raw_s);
        return STATUS_ERR;
    }

    sort_scan_records_by_rssi(p_raw_s, raw_count_u16);

    UINT16 out_idx_u16 = 0u;
    for (UINT16 i = 0u; i < raw_count_u16 && out_idx_u16 < max_aps_u16; i++)
    {
        const CHAR* p_ssid_c = (const CHAR*)p_raw_s[i].ssid;
        if (p_ssid_c[0] == '\0' || strcmp(p_ssid_c, NETWORKING_AP_SSID) == 0)
        {
            continue;
        }

        BOOL duplicate_b = FALSE;
        for (UINT16 prev_u16 = 0u; prev_u16 < out_idx_u16; prev_u16++)
        {
            if (strcmp(p_out_aps_s[prev_u16].ssid_c, p_ssid_c) == 0)
            {
                duplicate_b = TRUE;
                break;
            }
        }
        if (duplicate_b == TRUE)
        {
            continue;
        }

        memset(&p_out_aps_s[out_idx_u16], 0, sizeof(p_out_aps_s[out_idx_u16]));
        strncpy(p_out_aps_s[out_idx_u16].ssid_c, p_ssid_c, sizeof(p_out_aps_s[out_idx_u16].ssid_c) - 1u);
        p_out_aps_s[out_idx_u16].rssi_i8     = p_raw_s[i].rssi;
        p_out_aps_s[out_idx_u16].authmode_u8 = (UINT8)p_raw_s[i].authmode;
        out_idx_u16++;
    }

    free(p_raw_s);
    *p_out_count_u16 = out_idx_u16;
    return STATUS_OK;
}

STATUS_E NETWORKING_connect_sta_probe(
    const CHAR* p_ssid_c,
    const CHAR* p_pass_c,
    CHAR* p_out_ip_c,
    size_t ip_cap,
    CHAR* p_out_err_c,
    size_t err_cap,
    BOOL* p_out_holdover_b
)
{
    if (p_ssid_c == NULL || p_ssid_c[0] == '\0' || strlen(p_ssid_c) > 32u || net_mutex_s == NULL)
    {
        if (p_out_err_c != NULL && err_cap > 0u)
        {
            (void)snprintf(p_out_err_c, err_cap, "Invalid SSID.");
        }
        return STATUS_ERR_PARAM;
    }

    const CHAR* p_clean_pass_c = (p_pass_c != NULL) ? p_pass_c : "";
    if (strlen(p_clean_pass_c) > 64u)
    {
        if (p_out_err_c != NULL && err_cap > 0u)
        {
            (void)snprintf(p_out_err_c, err_cap, "Password exceeds 64 characters.");
        }
        return STATUS_ERR_PARAM;
    }

    if (p_out_ip_c != NULL && ip_cap > 0u)
    {
        p_out_ip_c[0] = '\0';
    }
    if (p_out_err_c != NULL && err_cap > 0u)
    {
        p_out_err_c[0] = '\0';
    }
    if (p_out_holdover_b != NULL)
    {
        *p_out_holdover_b = FALSE;
    }

    NETWORKING_notify_portal_activity();

    if (xSemaphoreTake(net_mutex_s, pdMS_TO_TICKS(15000)) != pdTRUE)
    {
        if (p_out_err_c != NULL && err_cap > 0u)
        {
            (void)snprintf(p_out_err_c, err_cap, "Wi-Fi controller busy.");
        }
        return STATUS_ERR;
    }

    if (portal_active_b == FALSE || net_shutting_down_b == TRUE || sta_probe_in_progress_b == TRUE)
    {
        xSemaphoreGive(net_mutex_s);
        if (p_out_err_c != NULL && err_cap > 0u)
        {
            (void)snprintf(p_out_err_c, err_cap, "Portal busy or shutting down.");
        }
        return STATUS_ERR;
    }

    if (ensure_wifi_driver_inited_locked() < STATUS_OK)
    {
        xSemaphoreGive(net_mutex_s);
        if (p_out_err_c != NULL && err_cap > 0u)
        {
            (void)snprintf(p_out_err_c, err_cap, "Wi-Fi driver failed to initialize.");
        }
        return STATUS_ERR;
    }

    stop_timer_quiet(timer_sta_retry_s);
    stop_timer_quiet(timer_ap_holdover_s);

    if (radio_started_b == TRUE)
    {
        suppress_disconnect_evt_b = TRUE;
        (void)esp_wifi_disconnect();
        suppress_disconnect_evt_b = FALSE;
    }

    wifi_mode_t target_mode_e = (ap_active_b == TRUE) ? WIFI_MODE_APSTA : WIFI_MODE_STA;
    (void)esp_wifi_set_mode(target_mode_e);
    if (ap_active_b == TRUE)
    {
        apply_ap_config_locked();
    }
    apply_sta_config_locked(p_ssid_c, p_clean_pass_c);
    ensure_radio_started_locked();

    (void)xEventGroupClearBits(sta_probe_eg_s, STA_PROBE_BIT_GOT_IP | STA_PROBE_BIT_FAIL);
    sta_probe_fail_reason_u8 = 0u;
    portENTER_CRITICAL(&probe_spinlock_s);
    memset(sta_probe_ip_c, 0, sizeof(sta_probe_ip_c));
    portEXIT_CRITICAL(&probe_spinlock_s);

    sta_probe_in_progress_b = TRUE;
    sta_connecting_b        = TRUE;

    esp_err_t conn_err = esp_wifi_connect();
    if (conn_err != ESP_OK)
    {
        sta_probe_in_progress_b = FALSE;
        sta_connecting_b        = FALSE;
        xSemaphoreGive(net_mutex_s);
        if (p_out_err_c != NULL && err_cap > 0u)
        {
            (void)snprintf(p_out_err_c, err_cap, "Wi-Fi connect start failed (%s).", esp_err_to_name(conn_err));
        }
        return STATUS_ERR;
    }

    /* Release net_mutex_s while waiting so shutdown commands can abort probe without deadlock. */
    xSemaphoreGive(net_mutex_s);

    EventBits_t bits = xEventGroupWaitBits(
        sta_probe_eg_s,
        STA_PROBE_BIT_GOT_IP | STA_PROBE_BIT_FAIL,
        pdTRUE,
        pdFALSE,
        pdMS_TO_TICKS(NET_PROBE_TIMEOUT_MS)
    );

    (void)xSemaphoreTake(net_mutex_s, portMAX_DELAY);

    sta_probe_in_progress_b = FALSE;
    sta_connecting_b        = FALSE;

    if (portal_active_b == FALSE || net_shutting_down_b == TRUE || wifi_driver_inited_b == FALSE)
    {
        xSemaphoreGive(net_mutex_s);
        if (p_out_err_c != NULL && err_cap > 0u)
        {
            (void)snprintf(p_out_err_c, err_cap, "Portal shutting down.");
        }
        return STATUS_ERR;
    }

    if ((bits & STA_PROBE_BIT_GOT_IP) != 0u)
    {
        CHAR got_ip_c[16] = {0};
        portENTER_CRITICAL(&probe_spinlock_s);
        memcpy(got_ip_c, sta_probe_ip_c, sizeof(got_ip_c));
        portEXIT_CRITICAL(&probe_spinlock_s);

        SHELL_CONFIG_T cfg_s = {0};
        SHELL_CONFIG_copy(&cfg_s);
        memset(cfg_s.wifi_ssid_c, 0, sizeof(cfg_s.wifi_ssid_c));
        memset(cfg_s.wifi_pass_c, 0, sizeof(cfg_s.wifi_pass_c));
        strncpy(cfg_s.wifi_ssid_c, p_ssid_c, sizeof(cfg_s.wifi_ssid_c) - 1u);
        strncpy(cfg_s.wifi_pass_c, p_clean_pass_c, sizeof(cfg_s.wifi_pass_c) - 1u);
        (void)SHELL_CONFIG_save(&cfg_s);

        sta_connected_b    = TRUE;
        sta_want_connect_b = TRUE;
        sta_retry_count_u8 = 0u;
        memset(sta_ip_c, 0, sizeof(sta_ip_c));
        strncpy(sta_ip_c, got_ip_c, sizeof(sta_ip_c) - 1u);

        start_or_restart_sntp_service(cfg_s.ntp_server_c);
        start_or_update_mdns(cfg_s.hostname_c);
        publish_wifi_state_locked(CLOCK_WIFI_CONNECTED);

        if (ap_active_b == TRUE)
        {
            if (p_out_holdover_b != NULL)
            {
                *p_out_holdover_b = TRUE;
            }
            arm_oneshot_timer(timer_ap_holdover_s, NET_AP_HOLDOVER_US);
            ESP_LOGI(LOG_TAG, "STA probe connected (IP=%s); holding SoftAP open for 60s.", sta_ip_c);
        }

        if (p_out_ip_c != NULL && ip_cap > 0u)
        {
            (void)snprintf(p_out_ip_c, ip_cap, "%s", sta_ip_c);
        }

        xSemaphoreGive(net_mutex_s);
        return STATUS_OK;
    }

    suppress_disconnect_evt_b = TRUE;
    (void)esp_wifi_disconnect();
    suppress_disconnect_evt_b = FALSE;

    sta_connected_b    = FALSE;
    sta_want_connect_b = FALSE;
    memset(sta_ip_c, 0, sizeof(sta_ip_c));

    UINT8 fail_reason_u8 = sta_probe_fail_reason_u8;
    if (p_out_err_c != NULL && err_cap > 0u)
    {
        if ((bits & STA_PROBE_BIT_FAIL) != 0u)
        {
            (void)snprintf(p_out_err_c, err_cap, "%s", disconnect_reason_to_message(fail_reason_u8));
        }
        else
        {
            (void)snprintf(p_out_err_c, err_cap, "Timed out waiting for router DHCP/connection.");
        }
    }

    /* Keep SoftAP open during setup, or rejoin previous saved LAN if probed from STA mode. */
    SHELL_CONFIG_T prev_cfg_s = {0};
    SHELL_CONFIG_copy(&prev_cfg_s);
    if (ap_active_b == FALSE && prev_cfg_s.wifi_ssid_c[0] != '\0')
    {
        apply_sta_config_locked(prev_cfg_s.wifi_ssid_c, prev_cfg_s.wifi_pass_c);
        sta_want_connect_b = TRUE;
        sta_connecting_b   = TRUE;
        sta_retry_count_u8 = 0u;
        publish_wifi_state_locked(CLOCK_WIFI_CONNECTING);
        (void)esp_wifi_connect();
    }
    else
    {
        apply_sta_config_locked("", "");
        publish_wifi_state_locked((ap_active_b == TRUE) ? current_wifi_mode_e : CLOCK_WIFI_ERROR);
    }

    xSemaphoreGive(net_mutex_s);
    return STATUS_ERR;
}

STATUS_E NETWORKING_forget_wifi(void)
{
    SHELL_CONFIG_T cfg_s = {0};
    SHELL_CONFIG_copy(&cfg_s);
    memset(cfg_s.wifi_ssid_c, 0, sizeof(cfg_s.wifi_ssid_c));
    memset(cfg_s.wifi_pass_c, 0, sizeof(cfg_s.wifi_pass_c));
    STATUS_E save_e = SHELL_CONFIG_save(&cfg_s);
    if (save_e < STATUS_OK && save_e != STATUS_NO_CHANGE)
    {
        return save_e;
    }

    if (portal_active_b == TRUE)
    {
        return NETWORKING_set_portal(TRUE, TRUE);
    }

    return STATUS_OK;
}

const CHAR* NETWORKING_authmode_to_str(UINT8 authmode_u8)
{
    switch ((wifi_auth_mode_t)authmode_u8)
    {
        case WIFI_AUTH_OPEN:            return "OPEN";
        case WIFI_AUTH_WEP:             return "WEP";
        case WIFI_AUTH_WPA_PSK:         return "WPA";
        case WIFI_AUTH_WPA2_PSK:        return "WPA2";
        case WIFI_AUTH_WPA_WPA2_PSK:    return "WPA/WPA2";
        case WIFI_AUTH_WPA3_PSK:        return "WPA3";
        case WIFI_AUTH_WPA2_WPA3_PSK:   return "WPA2/WPA3";
        case WIFI_AUTH_OWE:             return "OWE";
        default:                        return "SECURED";
    }
}
