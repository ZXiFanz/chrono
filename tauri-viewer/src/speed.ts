// Keep CSS, Web Animations and number interpolation on one time scale.
export function duration(ms: number): number {
  switch (document.documentElement.dataset.speed) {
    case "off": return 0;
    case "slow": return ms * 1.4;
    case "fast": return ms * 0.7;
    default: return ms;
  }
}

function syncSpeed() {
  const scale = duration(1);
  document.documentElement.style.setProperty("--motion-factor", String(scale));
  if (scale === 0) {
    // Finish in-flight transitions as well as disabling future ones.
    for (const anim of document.getAnimations()) {
      if (anim.playbackRate && Number.isFinite(anim.effect?.getComputedTiming().endTime)) anim.finish();
    }
  }
}

syncSpeed();
new MutationObserver(syncSpeed).observe(document.documentElement, {
  attributes: true, attributeFilter: ["data-speed"],
});
