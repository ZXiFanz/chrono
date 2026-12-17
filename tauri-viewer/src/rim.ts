import "./rim.css";

export function applyRim(mode: "plain" | "fine" | "liquid"): void {
  document.documentElement.dataset.rim = mode;
}

// Reuse backdrop.ts's eased light position, including its throttle and drag pause.
export function syncRimLight(x: number, y: number): void {
  if (document.documentElement.dataset.speed === "off") return;
  document.querySelector<HTMLElement>(".win-rim")?.style.setProperty("--rim-spot", Math.round(x) + "px " + Math.round(y) + "px");
}
