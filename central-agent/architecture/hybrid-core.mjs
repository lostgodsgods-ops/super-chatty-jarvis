/**
 * REDULTRON hybrid-core edge adapter.
 *
 * Cloudflare Workers cannot execute Python in-process. Heavy processing therefore
 * runs in a separately deployed Python HTTPS service; this adapter is the only
 * supported edge-to-Python boundary. It fails closed when configuration is absent.
 */
const MAX_INPUT_CHARS = 16000;
export const HYBRID_CORE_MAX_BODY_BYTES = 16 * 1024;
export const HYBRID_CORE_TIMEOUT_MS = 20_000;
const ALLOWED_TASKS = new Set(["summarize", "extract_keywords", "classify_text"]);
const REQUEST_TIMEOUT_MS = HYBRID_CORE_TIMEOUT_MS;
const MIN_OWNER_SECRET_LENGTH = 32;

export class HybridCoreError extends Error {
  constructor(code, status = 502) {
    super(code);
    this.name = "HybridCoreError";
    this.code = code;
    this.status = status;
  }
}

export function validateHybridTask(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HybridCoreError("HYBRID_INVALID_REQUEST", 400);
  }
  const task = typeof input.task === "string" ? input.task.trim() : "";
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!ALLOWED_TASKS.has(task)) throw new HybridCoreError("HYBRID_TASK_NOT_ALLOWED", 400);
  if (!text || text.length > MAX_INPUT_CHARS) throw new HybridCoreError("HYBRID_TEXT_LENGTH_INVALID", 400);
  return { task, text };
}

function parseHybridEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        (url.pathname !== "/" && url.pathname !== "/v1/execute")) {
      return null;
    }
    if (url.pathname === "/") url.pathname = "/v1/execute";
    return url;
  } catch {
    return null;
  }
}

/**
 * Return configuration-only diagnostics. Never return the endpoint, host, secret,
 * secret length, or request headers. Configuration does not prove reachability or
 * equality between the Worker secret and the sidecar secret.
 */
export function inspectHybridCoreConfiguration(env = {}) {
  const phpEndpoint = typeof env?.PHP_CORE_URL === "string" ? env.PHP_CORE_URL.trim() : "";
  const pythonEndpoint = typeof env?.PYTHON_CORE_URL === "string" ? env.PYTHON_CORE_URL.trim() : "";
  const provider = phpEndpoint ? "php" : pythonEndpoint ? "python" : "none";
  const endpoint = provider === "php" ? phpEndpoint : pythonEndpoint;
  const secret = typeof env?.OWNER_SECRET === "string" ? env.OWNER_SECRET : "";
  const endpointConfigured = endpoint.length > 0;
  const endpointValid = endpointConfigured && parseHybridEndpoint(endpoint) !== null;
  const ownerSecretConfigured = secret.length > 0;
  // Python secrets.compare_digest requires ASCII strings; reject non-ASCII before the request.
  // Do not silently normalize a shared authentication secret: the sidecar compares
  // the configured value exactly, so surrounding whitespace can cause auth drift.
  const ownerSecretPolicyValid = secret.length >= MIN_OWNER_SECRET_LENGTH &&
    secret === secret.trim() && !/[\r\n]/.test(secret) && /^[\x00-\x7F]*$/.test(secret);

  let failureCode = null;
  if (!endpointConfigured || !ownerSecretConfigured) failureCode = "HYBRID_CORE_NOT_CONFIGURED";
  else if (!endpointValid) failureCode = "HYBRID_CORE_URL_INVALID";
  else if (!ownerSecretPolicyValid) failureCode = "HYBRID_CORE_SECRET_INVALID";

  return {
    provider,
    endpointConfigured,
    endpointValid,
    ownerSecretConfigured,
    ownerSecretPolicyValid,
    readyForRequest: failureCode === null,
    failureCode,
    runtimeReachabilityVerified: false,
    ownerSecretMatchVerified: false
  };
}

/** Validate the documented result shape shared by the Python and PHP sidecars. */
export function validateHybridResultSchema(task, value) {
  if (task === "summarize") return typeof value === "string" && value.length <= 2000;
  if (task === "extract_keywords") {
    return Array.isArray(value) && value.length <= 12 && value.every(item =>
      item && typeof item === "object" && !Array.isArray(item) &&
      typeof item.term === "string" && Number.isInteger(item.count) && item.count > 0);
  }
  if (task === "classify_text") {
    return Boolean(value && typeof value === "object" && !Array.isArray(value) &&
      Array.isArray(value.labels) && value.labels.length > 0 &&
      value.labels.every(label => typeof label === "string") &&
      Number.isInteger(value.characters) && value.characters >= 0);
  }
  return false;
}

export async function executeHybridTask(input, env, options = {}) {
  const payload = validateHybridTask(input);
  const diagnostics = inspectHybridCoreConfiguration(env);
  if (!diagnostics.endpointConfigured || !diagnostics.ownerSecretConfigured) {
    throw new HybridCoreError("HYBRID_CORE_NOT_CONFIGURED", 503);
  }
  if (!diagnostics.endpointValid) throw new HybridCoreError("HYBRID_CORE_URL_INVALID", 503);
  if (!diagnostics.ownerSecretPolicyValid) throw new HybridCoreError("HYBRID_CORE_SECRET_INVALID", 503);

  const phpEndpoint = typeof env?.PHP_CORE_URL === "string" ? env.PHP_CORE_URL.trim() : "";
  const pythonEndpoint = typeof env?.PYTHON_CORE_URL === "string" ? env.PYTHON_CORE_URL.trim() : "";
  const usePhpCore = diagnostics.provider === "php";
  const endpoint = usePhpCore ? phpEndpoint : pythonEndpoint;
  // Owner secrets are opaque credentials: never normalize them. Reject padding so the
  // Worker cannot silently send a value different from the sidecar's exact comparison.
  const secret = typeof env?.OWNER_SECRET === "string" ? env.OWNER_SECRET : "";
  const url = parseHybridEndpoint(endpoint);
  if (!url) throw new HybridCoreError("HYBRID_CORE_URL_INVALID", 503);

  const requestId = typeof options.requestId === "string" && /^[A-Za-z0-9._:-]{8,64}$/.test(options.requestId)
    ? options.requestId : crypto.randomUUID();
  const requestBody = JSON.stringify(payload);
  // PHP Core retains its separately documented 10 KiB contract; Python Core accepts 16 KiB.
  const maxBodyBytes = usePhpCore ? 10 * 1024 : HYBRID_CORE_MAX_BODY_BYTES;
  if (new TextEncoder().encode(requestBody).byteLength > maxBodyBytes) {
    throw new HybridCoreError("HYBRID_CORE_PAYLOAD_TOO_LARGE", 413);
  }
  const fetchImpl = typeof options.fetchImpl === "function" ? options.fetchImpl : fetch;
  let response;
  try {
    response = await fetchImpl(url.toString(), {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        "accept": "application/json",
        "user-agent": "REDULTRON-HybridCore/1.0",
        "x-request-id": requestId,
        "x-owner-secret": secret
      },
      body: requestBody,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  } catch (error) {
    const failure = new HybridCoreError(error?.name === "TimeoutError" || error?.name === "AbortError"
      ? "HYBRID_CORE_TIMEOUT" : "HYBRID_CORE_UNAVAILABLE", 502);
    failure.requestId = requestId;
    console.warn("hybrid_core_upstream_unavailable", { requestId, code: failure.code });
    throw failure;
  }
  if (response.status === 401 || response.status === 403) {
    const failure = new HybridCoreError("HYBRID_CORE_AUTH_REJECTED", response.status);
    failure.upstreamStatus = response.status;
    failure.requestId = requestId;
    console.warn("hybrid_core_upstream_auth_rejected", { requestId, upstreamStatus: response.status });
    throw failure;
  }
  if (response.status === 413) {
    const failure = new HybridCoreError("HYBRID_CORE_PAYLOAD_TOO_LARGE", 413);
    failure.upstreamStatus = 413;
    failure.requestId = requestId;
    console.warn("hybrid_core_upstream_payload_rejected", { requestId, upstreamStatus: 413 });
    throw failure;
  }
  if (!response.ok) {
    const error = new HybridCoreError("HYBRID_CORE_UPSTREAM_FAILED", 502);
    error.upstreamStatus = response.status;
    error.requestId = requestId;
    console.warn("hybrid_core_upstream_http_failure", { requestId, upstreamStatus: response.status, code: error.code });
    throw error;
  }

  let result;
  try { result = await response.json(); } catch {
    const failure = new HybridCoreError("HYBRID_CORE_INVALID_RESPONSE", 502);
    failure.requestId = requestId;
    throw failure;
  }
  if (!result || result.ok !== true || result.task !== payload.task || !("result" in result)) {
    throw new HybridCoreError("HYBRID_CORE_INVALID_RESPONSE", 502);
  }
  const value = result.result;
  if (!validateHybridResultSchema(payload.task, value)) {
    throw new HybridCoreError("HYBRID_CORE_INVALID_RESPONSE", 502);
  }
  return { ok: true, engine: usePhpCore ? "php-edge-hybrid" : "python-edge-hybrid", task: payload.task, result: value };
}
