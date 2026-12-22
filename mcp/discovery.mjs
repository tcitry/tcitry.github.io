// RFC 9728 and RFC 8414 insert the well-known prefix before the URI's path.
function wellKnown(uri, name) {
  const url = new URL(uri);
  url.pathname = `/.well-known/${name}${url.pathname === '/' ? '' : url.pathname}`;
  return url;
}

export const protectedResourceMetadataUrl = resource => wellKnown(resource, 'oauth-protected-resource');
export const authorizationServerMetadataUrl = issuer => wellKnown(issuer, 'oauth-authorization-server');
