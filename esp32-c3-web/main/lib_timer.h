/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~
 * NAME:
 *      lib_timer.h
 *
 * PURPOSE:
 *      Part of the general library for projects.
 *
 *      This file defines several common timer routines, abstracting from the
 *      hardware of the given target.
 *
 * DEPENDENCIES:
 *      lib_includes.h
 *
 *~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*
 * (C) Andrew Bright 2023, github.com/e5h
 *~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

#ifndef WC_LIB_TIMER_H
#define WC_LIB_TIMER_H

#ifdef __cplusplus
extern "C" {
#endif

/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*][ GLOBAL : Exportable Function Prototypes ][*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/
/*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*~*/

extern void     TIMER_TickMsUpdate(void);
extern UINT64   TIMER_GetTickMs(void);
extern UINT64   TIMER_TimerStartMs(UINT64 duration_ms_u64);
extern BOOL     TIMER_TimerHasExpiredMs(UINT64 timestamp_ms_u64);

#ifdef __cplusplus
}
#endif

#endif
