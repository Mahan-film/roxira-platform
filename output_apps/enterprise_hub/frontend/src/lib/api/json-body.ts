/**
 * JSON request-body serialiser shared by apiRequest.
 * A string body is assumed to be already encoded and is sent unchanged, so a caller that
 * pre-stringifies cannot cause double encoding (the server would answer 400).
 */
export function serializeJsonBody(body: unknown): string | undefined {
  if (!body) return undefined;
  return typeof body === "string" ? body : JSON.stringify(body);
}
