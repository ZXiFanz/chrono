import { listen } from "@tauri-apps/api/event";
import "./modalFocus.css";

export function bindModalFocus() {
  void listen("chrono-settings-clear", () => document.body.classList.remove("settings-focus"));
  void listen<{ kind: string }>("chrono-modal-hello", ({ payload }) => {
    if (payload?.kind === "settings") document.body.classList.add("settings-focus");
  });
}
