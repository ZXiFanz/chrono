import { emit, listen } from "@tauri-apps/api/event";
import { applyRim } from "./rim";
import "./motion.css";
import "./appearance.css";

const alphaKey = "chrono-transparency";
const speedKey = "chrono-animation-speed";
const rimKey = "chrono-rim";
const keys = [alphaKey, speedKey, rimKey];

export function initAppearance(label: string) {
  const root = document.documentElement;
  const settings = label === "modal-settings";
  const slider = document.querySelector<HTMLInputElement>("#glass-level")!;
  const output = document.querySelector<HTMLOutputElement>("#glass-label")!;
  const alphaReset = document.querySelector<HTMLButtonElement>("#glass-reset")!;
  const group = (id: string) => document.querySelectorAll<HTMLButtonElement>("#" + id + "-pills button");

  function mark(id: string, selected: string, defaultValue: string) {
    for (const button of group(id)) {
      const on = button.dataset.value === selected;
      button.classList.toggle("active", on);
      button.setAttribute("aria-pressed", String(on));
    }
    document.querySelector<HTMLButtonElement>("#" + id + "-reset")!.disabled = selected === defaultValue;
  }

  function apply(key: string) {
    const v = localStorage.getItem(key);
    if (key === alphaKey) {
      const value = v && /^\d{1,3}$/.test(v) && +v <= 100 ? +v : 50;
      root.style.setProperty("--transparency", String(value / 100));
      if (settings) {
        slider.value = String(value);
        output.value = value + "%";
        slider.style.setProperty("--level", output.value);
        alphaReset.disabled = value === 50;
      }
    } else if (key === speedKey) {
      const speed = v === "off" || v === "slow" || v === "fast" ? v : "normal";
      if (root.dataset.speed !== speed) root.dataset.speed = speed;
      if (settings) mark("speed", speed, "normal");
    } else if (key === rimKey) {
      const mode = v === "fine" || v === "liquid" ? v : "plain";
      if (label === "main") applyRim(mode);
      if (settings) mark("rim", mode, "plain");
    }
  }
  keys.forEach(apply);
  window.addEventListener("storage", e => {
    if (e.key && keys.includes(e.key)) apply(e.key);
  });
  // Cross-window signals reread the latest value, so older events cannot undo a reset.
  if (!settings) {
    void listen<string>("chrono-appearance", ({ payload }) => {
      if (keys.includes(payload)) apply(payload);
    });
    return;
  }
  function save(key: string, value: string) {
    localStorage.setItem(key, value);
    apply(key);
    void emit("chrono-appearance", key);
  }
  let pending = 0;
  function updateLevel() {
    cancelAnimationFrame(pending);
    pending = 0;
    save(alphaKey, slider.value);
  }
  slider.addEventListener("input", () => {
    output.value = slider.value + "%";
    slider.style.setProperty("--level", output.value);
    if (!pending) pending = requestAnimationFrame(updateLevel);
  });
  slider.addEventListener("change", updateLevel);
  alphaReset.onclick = () => { slider.value = "50"; updateLevel(); };
  for (const [id, key, fallback] of [["speed", speedKey, "normal"], ["rim", rimKey, "plain"]]) {
    for (const button of group(id)) {
      button.onclick = () => save(key, button.dataset.value!);
    }
    document.querySelector<HTMLButtonElement>("#" + id + "-reset")!.onclick = () => save(key, fallback);
  }
  // Reuse the existing commands for capture and polling. Never change recording or autostart.
  for (const [id, value] of [["bg", "60"], ["refresh", "1"]]) {
    const reset = document.querySelector<HTMLButtonElement>("#" + id + "-reset")!;
    const original = document.querySelector<HTMLButtonElement>("#" + id + '-pills [data-value="' + value + '"]')!;
    reset.onclick = () => original.click();
    group(id).forEach(button => button.addEventListener("click", () => {
      reset.disabled = button.dataset.value === value;
    }));
    reset.disabled = id === "bg" ? localStorage.getItem("chrono-glass-live") !== "0"
      : !["5","10","30","60"].includes(localStorage.getItem("chrono-refresh") ?? "");
  }
}
