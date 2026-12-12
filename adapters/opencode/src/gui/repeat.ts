/**
 * The repeat guard. A voice that hits an error and then retries the exact same
 * call is stuck in a loop the developer has to watch and interrupt. Recognizing
 * that is one small pure rule, kept here so it can be tested without a call.
 */

export interface LastAction {
  /** The tool name and its arguments, so "same call" means the same thing. */
  key: string
  /** Whether that call came back as an error. */
  failed: boolean
}

/** A stable key for one tool call: the name plus its arguments. */
export function actionKey(name: string, parameters: Record<string, unknown>): string {
  let args = ""
  try {
    args = JSON.stringify(parameters, Object.keys(parameters).sort())
  } catch {
    args = ""
  }
  return `${name}|${args}`
}

/** True when this exact call already failed and is about to be repeated. */
export function isRepeatedFailure(last: LastAction | undefined, key: string): boolean {
  return last !== undefined && last.failed && last.key === key
}
