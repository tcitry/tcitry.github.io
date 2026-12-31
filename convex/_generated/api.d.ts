/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as articleLikes from "../articleLikes.js";
import type * as articleStoragePath from "../articleStoragePath.js";
import type * as assistant from "../assistant.js";
import type * as assistantModel from "../assistantModel.js";
import type * as assistantPublicSearch from "../assistantPublicSearch.js";
import type * as assistantQuote from "../assistantQuote.js";
import type * as assistantRetrievalConfig from "../assistantRetrievalConfig.js";
import type * as commentImages from "../commentImages.js";
import type * as commentShared from "../commentShared.js";
import type * as comments from "../comments.js";
import type * as consultations from "../consultations.js";
import type * as emailCloudflare from "../emailCloudflare.js";
import type * as emailNotifications from "../emailNotifications.js";
import type * as emailPreferences from "../emailPreferences.js";
import type * as emailProvider from "../emailProvider.js";
import type * as emailShared from "../emailShared.js";
import type * as giscusImport from "../giscusImport.js";
import type * as http from "../http.js";
import type * as indexNow from "../indexNow.js";
import type * as membership from "../membership.js";
import type * as notifications from "../notifications.js";
import type * as reader from "../reader.js";
import type * as writeBarrier from "../writeBarrier.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  articleLikes: typeof articleLikes;
  articleStoragePath: typeof articleStoragePath;
  assistant: typeof assistant;
  assistantModel: typeof assistantModel;
  assistantPublicSearch: typeof assistantPublicSearch;
  assistantQuote: typeof assistantQuote;
  assistantRetrievalConfig: typeof assistantRetrievalConfig;
  commentImages: typeof commentImages;
  commentShared: typeof commentShared;
  comments: typeof comments;
  consultations: typeof consultations;
  emailCloudflare: typeof emailCloudflare;
  emailNotifications: typeof emailNotifications;
  emailPreferences: typeof emailPreferences;
  emailProvider: typeof emailProvider;
  emailShared: typeof emailShared;
  giscusImport: typeof giscusImport;
  http: typeof http;
  indexNow: typeof indexNow;
  membership: typeof membership;
  notifications: typeof notifications;
  reader: typeof reader;
  writeBarrier: typeof writeBarrier;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  rateLimiter: import("@convex-dev/rate-limiter/_generated/component.js").ComponentApi<"rateLimiter">;
  agent: import("@convex-dev/agent/_generated/component.js").ComponentApi<"agent">;
};
