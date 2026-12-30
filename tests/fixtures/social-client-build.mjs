import {fileURLToPath} from 'node:url';
import {attachmentAlias} from './attachment-client-build.mjs';

// Only the isolated test build installs these substitutions. Existing
// production configuration remains unchanged until the coordinated cutover.
export const socialAlias = {
  name: 'isolated-social-client',
  setup(build) {
    attachmentAlias.setup(build);
    const resolve = (filter, name) => build.onResolve({filter}, () => ({
      path: fileURLToPath(new URL('../../src/components/' + name, import.meta.url)),
    }));
    resolve(/^\.\.\/social\/social-hooks$|^\.\.\/membership\/useMembership$/, 'social/worker-social-hooks.tsx');
    resolve(/^\.\.\/social\/social-session$/, 'social/worker-social-session.tsx');
    resolve(/^\.\.\/social\/social-errors$/, 'social/worker-social-errors.ts');
    resolve(/^\.\/reader-hooks(?:-panels)?$/, 'reader/worker-reader-hooks.tsx');
    resolve(/^(?:\.\/|\.\.\/email\/)email-hooks$/, 'email/worker-email-hooks.tsx');
    resolve(/^\.\/chat-hooks$/, 'chat/worker-chat-hooks.ts');
  },
};
