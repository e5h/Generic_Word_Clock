export type IndicatorId = "internet" | "status"
export type IndicatorMode = "off" | "on" | "blink_fast" | "blink_slow" | "breathe"

export type ButtonId = "wifi" | "color" | "light"
export type ButtonAction = "pressed" | "press_released" | "held" | "repeat" | "hold_released"

export type WifiMode = "off" | "connecting" | "connected" | "ap_portal" | "error"
export type Jp1Mode = "button" | "sensor"

export type DateTimeTable = {
	year: number,
	month: number,
	day: number,
	hour: number,
	min: number,
	sec: number,
	wday: number,
	valid: boolean,
	batteryLow: boolean,
}

export type NetStateTable = {
	mode: WifiMode,
	staConnected: boolean,
	apActive: boolean,
	portalActive: boolean,
	ip: string,
	ssid: string,
	hasSavedCredentials: boolean,
	jp1Mode: Jp1Mode,
}

export type HttpResponseTable = {
	status: number,
	contentType: string?,
	body: string,
}

export type ClockHandlers = {
	onInit: (() -> ())?,
	onTick: ((now: DateTimeTable) -> ())?,
	onRender: ((dtSec: number) -> boolean)?,
	onButton: ((button: ButtonId, action: ButtonAction) -> ())?,
	onAmbient: ((brightnessPct: number) -> ())?,
	onNetState: ((state: NetStateTable) -> ())?,
	onHttp: ((method: string, path: string, body: string) -> HttpResponseTable)?,
}

declare led: {
	clear: () -> (),
	setCount: (count: number) -> (),
	getCount: () -> number,
	setPixel: (index: number, r: number, g: number, b: number, brightnessPct: number?) -> (),
	setGlobalBrightness: (brightnessPct: number) -> (),
	getGlobalBrightness: () -> number,
	show: () -> (),
	setIndicator: (which: IndicatorId, mode: IndicatorMode) -> (),
}

declare time: {
	now: () -> DateTimeTable,
	uptimeMs: () -> number,
}

declare store: {
	loadJson: () -> string?,
	saveJson: (jsonStr: string) -> boolean,
	jsonEncode: (value: any) -> string,
	jsonDecode: (jsonStr: string) -> any,
}

declare net: {
	getState: () -> NetStateTable,
	setPortal: (enabled: boolean, forceApSetup: boolean?) -> (),
	requestSync: () -> (),
	fetch: (url: string) -> (boolean, string),
}

declare clock: {
	register: (handlers: ClockHandlers) -> (),
	log: (level: "info" | "warn" | "error", message: string) -> (),
}
