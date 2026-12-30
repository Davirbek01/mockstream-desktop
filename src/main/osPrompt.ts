// OS permission prompts (macOS «Allow … to access your microphone?») take focus
// away from the exam window. That is not the student leaving the exam, so the
// lockdown must not count it. Anything that opens such a prompt wraps it in
// `duringOsPrompt`; lockdown asks `osPromptActive()` on blur and swallows the
// focus that returns once the prompt closes.

let pending = 0
let graceUntil = 0
/** After the prompt closes the window may get blur/focus once more. */
const GRACE_MS = 1500

export function osPromptActive(now: number = Date.now()): boolean {
  return pending > 0 || now < graceUntil
}

export async function duringOsPrompt<T>(run: () => Promise<T>, now: () => number = Date.now): Promise<T> {
  pending += 1
  try {
    return await run()
  } finally {
    pending -= 1
    graceUntil = now() + GRACE_MS
  }
}

/** Tests only. */
export function resetOsPrompt(): void {
  pending = 0
  graceUntil = 0
}
