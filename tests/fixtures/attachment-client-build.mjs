import {fileURLToPath} from 'node:url';

export const attachmentAlias = {
  name: 'isolated-attachment-client',
  setup(build) {
    build.onResolve({filter: /^(?:\.\/|\.\.\/comments\/)attachment-hooks$/}, () => ({
      path: fileURLToPath(new URL('../../src/components/comments/worker-attachment-hooks.tsx', import.meta.url)),
    }));
  },
};
