// The default build continues to use the existing upload and discard APIs.
// The isolated attachment build resolves this module to worker-attachment-hooks.
import {useAuth} from '@clerk/react';
import {useMutation} from 'convex/react';
import {api} from '../../../convex/_generated/api';
import {uploadCommentImage} from './comment-image-upload';
import useAuthenticatedImage from './useAuthenticatedImage';
import type {AttachmentPurpose} from './attachment-shared';
import type {CommentImage} from './CommentImages';

export function useAttachmentActions(purpose: AttachmentPurpose) {
  const {getToken} = useAuth();
  const discard = useMutation(api.commentImages.discard);
  return {
    discard,
    upload: (file: File, _requestId: string, signal: AbortSignal) => uploadCommentImage(file, getToken, {purpose, signal}),
  };
}

export function useAttachmentImage(_purpose: AttachmentPurpose, image: CommentImage) {
  return useAuthenticatedImage(image.url ?? '');
}
