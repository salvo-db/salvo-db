import { randomBytes, createHmac } from "node:crypto";

const JWT_ALGORITHM = "HS256";
const JWT_TTL_SECONDS = 60 * 60 * 24 * 7;

function sign(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: JWT_ALGORITHM, typ: "JWT" })).toString("base64");
  const payloadBytes = Buffer.from(JSON.stringify(payload)).toString("base64");
  const unsigned = `${header}.${payloadBytes}`;
  const signingInput = Buffer.from(unsigned, "utf8");
  const secretBytes = Buffer.from(secret, "utf8");
  const hmac = createHmac("sha256", secretBytes).update(signingInput).digest("base64url");
  return `${unsigned}.${hmac}`;
}

function verify(token, secret) {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("Invalid JWT format");
  }
  const [headerBase64, payloadBase64, signatureBase64] = parts;
  const secretBytes = Buffer.from(secret, "utf8");
  const unsigned = `${headerBase64}.${payloadBase64}`;
  const expectedSig = Buffer.from(unsigned, "utf8");
  const hmac = createHmac("sha256", secretBytes).update(expectedSig).digest();
  const expectedSigBuf = Buffer.from(signatureBase64, "base64url");
  const sigBuf = hmac.subarray(0, expectedSigBuf.length);
  if (!constantTimeEqual(sigBuf, expectedSigBuf)) {
    throw new Error("Invalid JWT signature");
  }
  try {
    const payload = JSON.parse(Buffer.from(payloadBase64, "base64").toString("utf8"));
    return payload;
  } catch {
    throw new Error("Invalid JWT payload");
  }
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) {
    return false;
  }
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a[i] ^ b[i];
  }
  return result === 0;
}

export { sign, verify };