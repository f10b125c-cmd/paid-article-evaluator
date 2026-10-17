const stages = new Set(['browser_launch', 'context_setup', 'navigation', 'body_wait', 'boundary_wait', 'scope_validation', 'image_capture']);

// エラー本文・URL・ブラウザー出力を返さず、復旧に必要な段階と分類だけを残す。
export function publicReaderFailure(error, stage) {
  const safeStage = stages.has(stage) ? stage : 'unknown';
  const message = String(error?.message ?? error);
  const firstLine = message.split('\n', 1)[0];
  let code = 'PUBLIC_READ_FAILED';
  if (/^HTTP_(?:[0-9]{3}|UNKNOWN)$/.test(firstLine)) code = firstLine;
  else if (/^PUBLIC_IMAGE_(?:NOT_CONFIRMED|NOT_LOADED|CHANGED|OBSCURED|CAPTURE_LIMIT)$/.test(firstLine)) code = firstLine;
  else if (error?.name === 'TimeoutError') code = 'TIMEOUT';
  else if (safeStage === 'browser_launch') code = 'BROWSER_LAUNCH_FAILED';
  else if (safeStage === 'image_capture') code = 'PUBLIC_IMAGE_CAPTURE_FAILED';
  else if (/ERR_NAME_NOT_RESOLVED|EAI_AGAIN|ENOTFOUND/.test(message)) code = 'DNS_RESOLUTION_FAILED';
  else if (/net::ERR_|ECONNRESET|ECONNREFUSED/.test(message)) code = 'NETWORK_FAILED';
  return { code, stage: safeStage };
}
