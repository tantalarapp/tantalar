/** The reason of a failed request, in words that a page can show. The text of a server fault never reaches the page. */
type Failure = { readonly status?: number; readonly code?: string; readonly message?: string } | null | undefined;

/** The request got no answer, so the page wrote the message itself. Null in each other case. */
export function noAnswerReason(error: unknown): string | null {
  const { status, code, message } = (error as Failure) ?? {};
  return (code === "network" && status === undefined) || (code === "timeout" && status === 408) ? message ?? null : null;
}

/** The server refused the request, so nothing changed. After a lost answer, the change can still exist. */
export function wasRefused(error: unknown): boolean {
  const status = (error as Failure)?.status;
  return status !== undefined && status >= 400 && status < 500 && status !== 408;
}

/** A refusal has text that Tantalar wrote for the person. Each other failure uses the fallback. */
export function failureReason(error: unknown, fallback = "Tantalar had a fault. Try again."): string {
  const message = (error as Failure)?.message;
  if (wasRefused(error) && message && !message.startsWith("request failed")) return message;
  return noAnswerReason(error) ?? fallback;
}
