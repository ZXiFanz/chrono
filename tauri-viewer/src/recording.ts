import { invoke } from "@tauri-apps/api/core";

export type TrackerStatus = "external" | "stopped" | "local" | "conflict";
export const healthLabels = {
  starting: "正在启动…",
  database_error: "记录异常 · 数据库不可用",
  sample_error: "记录异常 · 采集失败",
  stale: "记录后台未响应",
  unknown: "后台状态未确认",
};
type TrackerHealth = "healthy" | keyof typeof healthLabels;

export async function recordingState() {
  const [on, running] = await Promise.all([
    invoke<boolean>("recording_get"),
    invoke<TrackerStatus>("tracker_status"),
  ]);
  const health = on && running === "local"
    ? await invoke<TrackerHealth>("tracker_health").catch(() => "unknown" as const)
    : null;
  const warning = running === "external" ? "外部库 · 只读" : health === null || health === "healthy" ? null : healthLabels[health] ?? healthLabels.unknown;
  return { on, running, warning };
}

export const conflictHint = "其他目录或旧版后台正在运行，请先退出该后台。";
