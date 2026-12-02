type ClerkSignInProps = {
  forceRedirectUrl?: string;
  signUpForceRedirectUrl?: string;
  withSignUp?: boolean;
  transferable?: boolean;
  oauthFlow?: 'auto' | 'redirect' | 'popup';
};

type ClerkSignInOpener = {
  openSignIn: (props?: ClerkSignInProps) => unknown;
};

export function panelClerkRedirect() {
  const currentPage = window.location.href;
  return {
    forceRedirectUrl: currentPage,
    signUpForceRedirectUrl: currentPage,
    withSignUp: true,
    // Full-page OAuth. A popup finishes on the Account Portal callback and
    // postMessages the opener; Safari ITP often nulls window.opener after the
    // Google hop, and Comet blocks that third-party script. Redirect keeps the
    // modal as the entry and returns this tab to forceRedirectUrl.
    oauthFlow: 'redirect' as const,
  };
}

export function openClerkSignIn(clerk: ClerkSignInOpener) {
  clerk.openSignIn({...panelClerkRedirect(), transferable: true});
}

export function googleOneTapRedirect() {
  const currentPage = window.location.href;
  return {
    signInForceRedirectUrl: currentPage,
    signUpForceRedirectUrl: currentPage,
  };
}
