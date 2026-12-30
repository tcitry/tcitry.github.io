export function backendErrorCategory(error: Error) {
  if (error.name === 'AbortError') return 'client_closed';
  if (error.message === 'UNAUTHENTICATED' || error.message === 'FORBIDDEN') return 'query_rejected';
  if (['QUERY_UNAVAILABLE', 'EMAIL_UNAVAILABLE', 'UNAVAILABLE', 'INVALID_RESPONSE'].includes(error.message)) return 'query_failed';
  return 'render_failed';
}
