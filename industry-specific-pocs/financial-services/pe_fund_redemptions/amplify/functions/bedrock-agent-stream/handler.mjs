// handler.mjs
import { createHash } from "node:crypto";
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from "@aws-sdk/client-bedrock-agentcore";

// Values the client may choose. Anything else is rejected (no free-text prompts or model ids).
export const ALLOWED_MODELS = new Set([
  "us.amazon.nova-micro-v1:0",
  "us.amazon.nova-pro-v1:0",
  "us.amazon.nova-premier-v1:0",
  "us.anthropic.claude-3-5-haiku-20241022-v1:0",
  "us.anthropic.claude-sonnet-4-20250514-v1:0",
]);
export const ALLOWED_PERSONALITIES = new Set(["pe", "mcp", "analyst"]);
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// The Function URL uses AWS_IAM auth, so IAM verifies the SigV4 signature before this code runs and
// fills requestContext.authorizer.iam. The caller's Cognito identity comes only from there, never
// from the request body or headers. Returns null (caller is refused) when it is missing.
export function getVerifiedOwner(event) {
  const identity = event?.requestContext?.authorizer?.iam?.cognitoIdentity;
  const identityId = identity?.amazonCognitoIdentityId;
  if (typeof identityId !== "string" || identityId.length === 0) return null;
  if (!Array.isArray(identity.amr) || !identity.amr.includes("authenticated")) return null;
  // Opaque, S3-key-safe owner id.
  return createHash("sha256").update(identityId).digest("hex").slice(0, 32);
}

// AgentCore runtime sessions are shared by id, so scope the id to the owner as well.
export function runtimeSessionIdFor(ownerId, sessionId) {
  return createHash("sha256").update(`${ownerId}:${sessionId}`).digest("hex");
}

// IMPORTANT: deploy with @aws-sdk/client-bedrock-agentcore (bundled or via a layer)

export const handler = awslambda.streamifyResponse(async (event, responseStream, context) => {
  const reject = (statusCode, message) => {
    const errStream = awslambda.HttpResponseStream.from(responseStream, {
      statusCode,
      headers: { "Content-Type": "application/json" },
    });
    errStream.write(JSON.stringify({ error: message }));
    errStream.end();
  };

  // Fail closed: no verified identity, no work.
  const ownerId = getVerifiedOwner(event);
  if (!ownerId) return reject(403, "Forbidden");

  let body = {};
  try { body = JSON.parse(event.body || "{}"); } catch {}
  const prompt      = body.prompt ?? "Hello";
  const sessionId   = body.session_id ?? "default-session";
  const model       = body.model ?? "us.amazon.nova-pro-v1:0";
  const personality = body.personality ?? "pe";

  if (typeof prompt !== "string" || typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) {
    return reject(400, "Invalid request");
  }
  if (!ALLOWED_MODELS.has(model) || !ALLOWED_PERSONALITIES.has(personality)) {
    return reject(400, "Invalid request");
  }

  const httpStream = awslambda.HttpResponseStream.from(responseStream, {
    statusCode: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive"
      // CORS headers removed - handled by Function URL configuration
    }
  });

  const region = process.env.AWS_REGION || "us-east-1";
  const runtimeArn = process.env.AGENTCORE_RUNTIME_ARN || "placeholder";
  const qualifier  = process.env.AGENTCORE_QUALIFIER || "DEFAULT";
  const s3SessionBucket = process.env.AGENT_SESSION_S3 || "";
  const fundDocumentsBucket = process.env.FUND_DOCUMENTS_BUCKET || "";
  const knowledgeBaseId = process.env.KNOWLEDGE_BASE_ID || "";

  // Log environment variables for debugging
  console.log('Environment variables:', {
    AWS_REGION: process.env.AWS_REGION,
    AGENTCORE_RUNTIME_ARN: process.env.AGENTCORE_RUNTIME_ARN,
    AGENTCORE_QUALIFIER: process.env.AGENTCORE_QUALIFIER,
    AGENT_SESSION_S3: process.env.AGENT_SESSION_S3,
    FUND_DOCUMENTS_BUCKET: process.env.FUND_DOCUMENTS_BUCKET,
    KNOWLEDGE_BASE_ID: process.env.KNOWLEDGE_BASE_ID,
    region,
    runtimeArn,
    qualifier,
    s3SessionBucket,
    fundDocumentsBucket,
    knowledgeBaseId
  });

  console.log('Request parameters:', { prompt, sessionId, model, personality, s3SessionBucket });

  const client = new BedrockAgentCoreClient({ region });

  // Pass all parameters including S3 session bucket and fund documents bucket to the agent
  const payload = JSON.stringify({ 
    prompt, 
    session_id: sessionId,
    owner_id: ownerId,
    model, 
    personality,
    s3sessionbucket: s3SessionBucket,
    fund_documents_bucket: fundDocumentsBucket,
    knowledge_base_id: knowledgeBaseId
  });

  const cmd = new InvokeAgentRuntimeCommand({
    agentRuntimeArn: runtimeArn,
    runtimeSessionId: runtimeSessionIdFor(ownerId, sessionId),
    payload,
    contentType: "application/json",
    accept: "text/event-stream",
    qualifier
  });

  try {
    const resp = await client.send(cmd);

    // Stream AgentCore SSE directly to client
    for await (const chunk of resp.response) {
      // chunk is Uint8Array that already contains "data: ..." SSE lines
      httpStream.write(chunk);
    }
  } catch (err) {
    // Emit an SSE error event so the client sees something useful
    const msg = (err?.message || "unknown error").replace(/\n/g, " ");
    httpStream.write(`event: error\ndata: ${msg}\n\n`);
  } finally {
    httpStream.end();
  }
});
