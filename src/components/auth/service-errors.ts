export function backendErrorCategory(error: Error) {
  if (error.message.includes('ConvexReactClient has already been closed')) return 'client_closed';
  if (error.name === 'ConvexError') return 'query_rejected';
  if (error.message.includes('[CONVEX Q(')) return 'query_failed';
  return 'render_failed';
}
