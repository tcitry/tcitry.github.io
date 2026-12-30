// Local identity transitions only. Every token still goes through the real
// Clerk verifier in workerd, signed with an ephemeral key per test run.
import {cloneElement, useSyncExternalStore} from 'react';

const observers = new Set();
const listeners = new Set();
let auth;
const clerk = {
  user:null, session:null,
  addListener(fn) {listeners.add(fn); fn(clerk); return () => listeners.delete(fn);},
  openSignIn(options) { window.requestedLogin=options; },
  openUserProfile(options) { window.requestedProfile=options; },
};

window.switchAccount = (userId, status='active') => {
  const sessionId = userId && crypto.randomUUID();
  const getToken = async (opts={}) => {
    if ('template' in opts) { window.invalidTemplate=true; throw Error('unexpected credential'); }
    return userId && window.testToken(userId,sessionId);
  };
  const user = userId && {id:userId,username:userId};
  clerk.user = user;
  clerk.session = userId && {id:sessionId, user, status, getToken, reload:async()=>{}};
  auth={userId,sessionId,getToken,isLoaded:true,isSignedIn:!!userId,sessionClaims:userId && {aud:'blog-api-dev'}};
  listeners.forEach(fn=>fn(clerk));
  observers.forEach(fn=>fn());
};
window.switchAccount(null);
export const useClerk=()=>clerk;
export const useAuth=()=>useSyncExternalStore(fn=>{observers.add(fn);return ()=>observers.delete(fn);},()=>auth);
export const useUser=()=>({...useAuth(),user:clerk.user});
export const useSession=()=>({...useAuth(),session:clerk.session});
export const ClerkProvider=({children})=>children;
export const ClerkLoaded=ClerkProvider, ClerkLoading=()=>null, ClerkFailed=()=>null;
export const Show=({when,children})=>useAuth().isSignedIn===(when==='signed-in') ? children:null;
export const SignInButton=({children,...opts})=>cloneElement(children,{onPress:()=>clerk.openSignIn(opts)});
export const UserButton=Object.assign(ClerkProvider,{MenuItems:ClerkProvider,
  Action:({label,onClick})=><button onClick={onClick}>{label}</button>});
