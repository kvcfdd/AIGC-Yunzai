/** 取消时立即结束等待。底层操作即使不支持 AbortSignal，迟到的返回值和异常也会被接收。 */
export function abortable(promise, signal) {
  if (!signal) return promise
  const cancelled = Promise.withResolvers()
  const onAbort = () => cancelled.reject(new DOMException("Aborted", "AbortError"))
  if (signal.aborted) onAbort()
  else signal.addEventListener("abort", onAbort, { once: true })
  return Promise.race([cancelled.promise, promise]).finally(() => signal.removeEventListener("abort", onAbort))
}
