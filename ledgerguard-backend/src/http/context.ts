/**
 * HTTP-facing alias for the shared trace context. The implementation lives in
 * `observability/context.ts` because the data layer needs it too.
 */
export {
  currentContext,
  currentLogger,
  currentTraceId,
  runWithRequestContext,
  type RequestContext,
} from '../observability/context';
