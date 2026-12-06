import { createHmac, randomBytes } from "node:crypto";
import { sign, verify } from "./jwt.js";

const JWT_TTL_SECONDS = 60 * 60 * 24 * 7;

function hashPassword(password, salt) {
  return createHmac("sha256", salt).update(password).digest("hex");
}

export class AuthError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function userKey(name) {
  return `user:${name.trim().toLowerCase()}`;
}

function parseUser(raw) {
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    return undefined;
  }
}

export function createAuth(database, options = {}) {
  const secret = options.secret ?? randomBytes(32).toString("hex");

  async function findUser(name) {
    if (typeof name !== "string") {
      return undefined;
    }
    const raw = await database.get(userKey(name));
    if (!raw) {
      return undefined;
    }
    return parseUser(raw);
  }

  async function registerUser(request) {
    const { name, password } = request.body ?? {};
    if (typeof name !== "string" || name.trim().length < 2) {
      throw new AuthError(400, "invalid_name", "A username of at least 2 characters is required.");
    }
    if (typeof password !== "string" || password.length < 6) {
      throw new AuthError(400, "invalid_password", "A password of at least 6 characters is required.");
    }
    if (await findUser(name)) {
      throw new AuthError(409, "username_exists", "That username is already taken.");
    }
    const salt = randomBytes(16).toString("hex");
    const passwordHash = hashPassword(password, salt);
    const user = { name: name.trim(), passwordHash, salt, createdAt: Date.now() };
    await database.put(userKey(user.name), Buffer.from(JSON.stringify(user)));
    return {
      user: { name: user.name, createdAt: user.createdAt },
      ...issueToken(user),
    };
  }

  async function loginUser(request) {
    const { name, password } = request.body ?? {};
    if (typeof name !== "string" || typeof password !== "string") {
      throw new AuthError(400, "invalid_credentials", "Username and password are required.");
    }
    const user = await findUser(name);
    if (user === undefined || user.passwordHash !== hashPassword(password, user.salt)) {
      throw new AuthError(401, "invalid_credentials", "Invalid username or password.");
    }
    return issueToken(user);
  }

  function issueToken(user) {
    const token = sign(
      { sub: user.name, exp: Date.now() / 1000 + JWT_TTL_SECONDS },
      secret,
    );
    return { token, expiresIn: JWT_TTL_SECONDS };
  }

  function verifyToken(token) {
    if (typeof token !== "string") {
      return undefined;
    }
    try {
      const payload = verify(token, secret);
      if (typeof payload.exp !== "number" || payload.exp < Date.now() / 1000) {
        return undefined;
      }
      return { name: payload.sub };
    } catch {
      return undefined;
    }
  }

  return { registerUser, loginUser, verifyToken };
}
