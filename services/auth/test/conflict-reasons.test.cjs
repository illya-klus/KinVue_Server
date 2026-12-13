const assert = require("node:assert/strict");
const { test } = require("node:test");

// D1 (QA-FINAL): a taken email or username must reach the client as a 409
// with a stable machine-readable reason, so the form can mark the right field.

function fakeHost(requestId) {
  const sent = {};
  const host = {
    switchToHttp() {
      return {
        getResponse() {
          return {
            status(code) {
              sent.status = code;
              return {
                json(body) {
                  sent.body = body;
                },
              };
            },
          };
        },
        getRequest() {
          return { headers: requestId ? { "x-request-id": requestId } : {} };
        },
      };
    },
  };
  return { host, sent };
}

async function filterBody(exception) {
  const { SharedHttpErrorFilter } =
    await import("../dist/shared-http-error.filter.js");
  const { host, sent } = fakeHost("req-409");
  new SharedHttpErrorFilter().catch(exception, host);
  return sent;
}

async function captured(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("expected a rejection");
}

test("duplicate email reaches the caller as 409 EMAIL_TAKEN", async () => {
  const { AuthIdentityRepository } =
    await import("../dist/modules/auth/auth-identity.repository.js");
  const repository = new AuthIdentityRepository({
    pool: {
      async query() {
        const error = new Error(
          "duplicate key value violates unique constraint",
        );
        error.code = "23505";
        error.constraint = "auth_identities_email_key";
        throw error;
      },
    },
  });
  const error = await captured(
    repository.createPending("user-id", "taken@example.com", "hash"),
  );
  const { status, body } = await filterBody(error);
  assert.equal(status, 409);
  assert.deepEqual(body, {
    code: "CONFLICT",
    reason: "EMAIL_TAKEN",
    message: "That email is already registered",
    requestId: "req-409",
  });
});

test("taken username from Users reaches the caller as 409 USERNAME_TAKEN", async () => {
  const { UsersProfileClient } =
    await import("../dist/modules/auth/users-profile.client.js");
  const client = new UsersProfileClient({
    getOrThrow: () => "http://users.internal.test",
  });
  const originalFetch = global.fetch;
  global.fetch = async () =>
    new Response(JSON.stringify({ code: "CONFLICT", message: "x" }), {
      status: 409,
      headers: { "content-type": "application/json" },
    });
  try {
    const error = await captured(
      client.createProfile({
        userId: "u",
        username: "taken_name",
        displayName: "Тест 🎬",
      }),
    );
    const { status, body } = await filterBody(error);
    assert.equal(status, 409);
    assert.equal(body.code, "CONFLICT");
    assert.equal(body.reason, "USERNAME_TAKEN");
    assert.equal(body.message, "That username is already taken");
  } finally {
    global.fetch = originalFetch;
  }
});

test("other conflicts stay generic and never echo internal text", async () => {
  const { ConflictException } = await import("@nestjs/common");
  for (const exception of [
    new ConflictException("Registration identity state changed"),
    new ConflictException({ reason: "SQL_STATE_23505", message: "leak" }),
  ]) {
    const { status, body } = await filterBody(exception);
    assert.equal(status, 409);
    assert.deepEqual(body, {
      code: "CONFLICT",
      message: "Request conflicts with current state",
      requestId: "req-409",
    });
  }
});
