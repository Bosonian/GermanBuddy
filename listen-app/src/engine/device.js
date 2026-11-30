// Device capability heuristics for the voice engine (pure, testable in Node).
//
// On phones and tablets (e.g. Chrome on Android), WebGPU compute shaders share
// the mobile GPU and unified memory bandwidth with the 120 Hz UI compositor and
// lack fine-grained preemption — running back-to-back fp32 Kokoro inferences
// freezes touch/scrolling and thrashes RAM (326 MB vs 177 MB for uint8 WASM).
// So in 'auto' mode, mobile browsers default to standard WebAssembly while
// keeping WebGPU selectable under Settings.

const MOBILE_UA = /Android|iPhone|iPad|iPod|Mobile/i;

/** True when running on a phone or tablet browser (works on main thread and in workers). */
export function isMobileDevice(nav = globalThis.navigator) {
  if (!nav) return false;
  if (nav.userAgentData?.mobile === true) return true;
  if (/Android/i.test(nav.userAgentData?.platform || '')) return true;
  const ua = nav.userAgent || '';
  if (MOBILE_UA.test(ua)) return true;
  // iPadOS Safari reports a desktop Macintosh UA with multi-touch support.
  if (/Macintosh/i.test(ua) && Number(nav.maxTouchPoints) > 1) return true;
  return false;
}

/**
 * CPU threads for ONNX Runtime WebAssembly:
 * - Desktop: up to 4 cores (measured optimal on a 4-core laptop).
 * - Mobile: half the cores, capped at 3, leaving big cores free for the
 *   browser UI, compositor and audio playback so the phone stays responsive.
 */
export function defaultWasmThreads(nav = globalThis.navigator) {
  const cores = Math.max(1, Number(nav?.hardwareConcurrency) || 1);
  if (isMobileDevice(nav)) return Math.max(1, Math.min(3, Math.floor(cores / 2)));
  return Math.max(1, Math.min(4, cores));
}

/**
 * Picks 'webgpu' or 'wasm' for the chosen engine mode.
 * Explicit 'webgpu' / 'webgpu-fp16' always uses WebGPU when available;
 * 'auto' uses WebGPU on desktop and 'wasm' on mobile.
 */
export function selectDevice({ mode = 'auto', webgpu = false, mobile = false } = {}) {
  if (!webgpu || mode === 'wasm') return 'wasm';
  if (mode === 'auto' && mobile) return 'wasm';
  return 'webgpu';
}
