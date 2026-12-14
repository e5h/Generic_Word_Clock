import type { ButtonAction, ButtonId, IndicatorMode } from "../types/clockHost";

export const BUTTON_DEBOUNCE_MS = 20;
export const BUTTON_HOLD_THRESHOLD_MS = 500;
export const BUTTON_PRE_REPEAT_MS = 500;
export const BUTTON_REPEAT_INTERVAL_MS = 100;

export const INDICATOR_FAST_PERIOD_MS = 240;
export const INDICATOR_SLOW_PERIOD_MS = 1200;
export const INDICATOR_BREATHE_PERIOD_MS = 3000;

export type ButtonEmitCallback = (button: ButtonId, action: ButtonAction) => void;

interface SingleButtonState {
  isDown: boolean;
  wasPressed: boolean;
  wasHeld: boolean;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  holdTimer: ReturnType<typeof setTimeout> | null;
  preRepeatTimer: ReturnType<typeof setTimeout> | null;
  repeatTimer: ReturnType<typeof setInterval> | null;
}

/**
 * Hardware-faithful tactile button FSM matching `esp32-c3-web/main/button.c`:
 * - Debounce (`20 ms`): `BTN_STATE_PRESS_DEBOUNCING` -> `pressed` (releases `< 20 ms` emit nothing)
 * - Short press (`< 500 ms` after `pressed`): `pressed` -> `press_released`
 * - Hold (`>= 500 ms` after `pressed`): `pressed` -> `held` -> `500 ms` `BTN_STATE_BEING_HELD` -> `repeat` (every `100 ms`) -> `hold_released`
 * - Plus deterministic 1-click `triggerTap(button)` and `triggerHold(button)` helpers.
 */
export class VirtualButtonController {
  private readonly emit: ButtonEmitCallback;
  private readonly debounceMs: number;
  private readonly holdMs: number;
  private readonly preRepeatMs: number;
  private readonly repeatMs: number;

  private readonly states: Record<ButtonId, SingleButtonState> = {
    wifi: {
      isDown: false,
      wasPressed: false,
      wasHeld: false,
      debounceTimer: null,
      holdTimer: null,
      preRepeatTimer: null,
      repeatTimer: null,
    },
    color: {
      isDown: false,
      wasPressed: false,
      wasHeld: false,
      debounceTimer: null,
      holdTimer: null,
      preRepeatTimer: null,
      repeatTimer: null,
    },
    light: {
      isDown: false,
      wasPressed: false,
      wasHeld: false,
      debounceTimer: null,
      holdTimer: null,
      preRepeatTimer: null,
      repeatTimer: null,
    },
  };

  constructor(
    emit: ButtonEmitCallback,
    options?: {
      debounceMs?: number;
      holdMs?: number;
      preRepeatMs?: number;
      repeatMs?: number;
    },
  ) {
    this.emit = emit;
    this.debounceMs = options?.debounceMs ?? BUTTON_DEBOUNCE_MS;
    this.holdMs = options?.holdMs ?? BUTTON_HOLD_THRESHOLD_MS;
    this.preRepeatMs = options?.preRepeatMs ?? BUTTON_PRE_REPEAT_MS;
    this.repeatMs = options?.repeatMs ?? BUTTON_REPEAT_INTERVAL_MS;
  }

  public pointerDown(button: ButtonId): void {
    const st = this.states[button];
    if (st.isDown) return;

    this.clearTimers(st);
    st.isDown = true;
    st.wasPressed = false;
    st.wasHeld = false;

    const enterPressHolding = () => {
      st.debounceTimer = null;
      if (!st.isDown) return;
      st.wasPressed = true;
      this.emit(button, "pressed");

      st.holdTimer = setTimeout(() => {
        st.holdTimer = null;
        if (!st.isDown) return;
        st.wasHeld = true;
        this.emit(button, "held");

        st.preRepeatTimer = setTimeout(() => {
          st.preRepeatTimer = null;
          if (!st.isDown) return;
          this.emit(button, "repeat");

          st.repeatTimer = setInterval(() => {
            if (!st.isDown) {
              this.clearTimers(st);
              return;
            }
            this.emit(button, "repeat");
          }, this.repeatMs);
        }, this.preRepeatMs);
      }, this.holdMs);
    };

    if (this.debounceMs <= 0) {
      enterPressHolding();
    } else {
      st.debounceTimer = setTimeout(enterPressHolding, this.debounceMs);
    }
  }

  public pointerUp(button: ButtonId): void {
    const st = this.states[button];
    if (!st.isDown) return;

    const pressed = st.wasPressed;
    const held = st.wasHeld;
    this.clearTimers(st);
    st.isDown = false;
    st.wasPressed = false;
    st.wasHeld = false;

    if (!pressed) return;
    this.emit(button, held ? "hold_released" : "press_released");
  }

  public triggerTap(button: ButtonId): void {
    const st = this.states[button];
    if (st.isDown) {
      const pressed = st.wasPressed;
      this.pointerUp(button);
      if (pressed) return;
    }
    this.emit(button, "pressed");
    this.emit(button, "press_released");
  }

  public triggerHold(button: ButtonId): void {
    const st = this.states[button];
    if (st.isDown) {
      this.clearTimers(st);
      st.isDown = false;
      st.wasPressed = false;
      st.wasHeld = false;
    }
    this.emit(button, "pressed");
    this.emit(button, "held");
    this.emit(button, "hold_released");
  }

  public isPressed(button: ButtonId): boolean {
    return this.states[button].isDown;
  }

  public dispose(): void {
    for (const id of ["wifi", "color", "light"] as const) {
      this.clearTimers(this.states[id]);
      this.states[id].isDown = false;
      this.states[id].wasPressed = false;
      this.states[id].wasHeld = false;
    }
  }

  private clearTimers(st: SingleButtonState): void {
    if (st.debounceTimer !== null) {
      clearTimeout(st.debounceTimer);
      st.debounceTimer = null;
    }
    if (st.holdTimer !== null) {
      clearTimeout(st.holdTimer);
      st.holdTimer = null;
    }
    if (st.preRepeatTimer !== null) {
      clearTimeout(st.preRepeatTimer);
      st.preRepeatTimer = null;
    }
    if (st.repeatTimer !== null) {
      clearInterval(st.repeatTimer);
      st.repeatTimer = null;
    }
  }
}

/**
 * Exact 1:1 port of `compute_mode_duty` in `esp32-c3-web/main/indicator.c`,
 * returning normalized intensity `0.0 .. 1.0`.
 * Because phase is derived directly from monotonic `nowMs`, `INTERNET` and `STATUS`
 * stay phase-locked when both are in `"blink_slow"` error mode.
 */
export function computeIndicatorIntensity(mode: IndicatorMode, nowMs: number): number {
  const safeMs = Math.max(0, Math.floor(nowMs));
  switch (mode) {
    case "off":
      return 0;
    case "on":
      return 1;
    case "blink_fast":
      return safeMs % INDICATOR_FAST_PERIOD_MS < INDICATOR_FAST_PERIOD_MS / 2 ? 1 : 0;
    case "blink_slow":
      return safeMs % INDICATOR_SLOW_PERIOD_MS < INDICATOR_SLOW_PERIOD_MS / 2 ? 1 : 0;
    case "breathe": {
      const halfPeriod = INDICATOR_BREATHE_PERIOD_MS / 2;
      const phase = safeMs % INDICATOR_BREATHE_PERIOD_MS;
      const triangle = phase <= halfPeriod ? phase : INDICATOR_BREATHE_PERIOD_MS - phase;
      const minDuty = 24 / 1023;
      const norm = triangle / halfPeriod;
      return minDuty + norm * norm * (1 - minDuty);
    }
    default:
      return 0;
  }
}
