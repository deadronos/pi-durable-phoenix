import { isAbsolute, posix, resolve } from "node:path";
import { type EnvTarget, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { RemoteExecutionEnv, sshArguments, sshConnection } from "@earendil-works/pi-env";

const HOST_KEY_ALIAS = "phoenix-pi-env";

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required when PHOENIX_PI_ENV_HOST is set`);
  return value;
}

function absolutePath(env: NodeJS.ProcessEnv, name: string, check = isAbsolute): string {
  const value = required(env, name);
  if (!check(value)) throw new Error(`${name} must be an absolute path`);
  return value;
}

function createPilot(env: NodeJS.ProcessEnv) {
  const host = env.PHOENIX_PI_ENV_HOST?.trim();
  if (!host) return undefined;

  const selected = required(env, "PHOENIX_PI_ENV_CONVERSATION_ID");
  const conversationId = selected === "root" ? ROOT_CONVERSATION_ID : Number(selected);
  if (
    selected !== "root" &&
    (!/^[1-9]\d*$/.test(selected) || !Number.isSafeInteger(conversationId))
  ) {
    throw new Error("PHOENIX_PI_ENV_CONVERSATION_ID must be root or a positive integer");
  }

  const portValue = env.PHOENIX_PI_ENV_PORT?.trim() || "22";
  const port = Number(portValue);
  if (!/^\d+$/.test(portValue) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PHOENIX_PI_ENV_PORT must be a port number from 1 to 65535");
  }

  const localCwd = resolve(absolutePath(env, "PHOENIX_PI_ENV_LOCAL_CWD"));
  const remoteCwd = posix.normalize(
    absolutePath(env, "PHOENIX_PI_ENV_REMOTE_CWD", posix.isAbsolute),
  );
  const target = {
    host,
    port,
    user: required(env, "PHOENIX_PI_ENV_USER"),
    identityFile: absolutePath(env, "PHOENIX_PI_ENV_IDENTITY_FILE"),
    knownHostsFile: absolutePath(env, "PHOENIX_PI_ENV_KNOWN_HOSTS_FILE"),
    hostKeyAlias: HOST_KEY_ALIAS,
    configFile: "none",
  };
  sshArguments(target);
  const { connection } = sshConnection(target);
  const execution = new RemoteExecutionEnv({
    connection,
    id: `pi-env:${target.user}@${host}:${port}:${remoteCwd}`,
    cwd: remoteCwd,
  });
  return { conversationId, localCwd, execution, connection };
}

export function createExecutionEnvironments({
  defaultCwd,
  processEnv = process.env,
}: {
  defaultCwd: string;
  processEnv?: NodeJS.ProcessEnv;
}) {
  const pilot = createPilot(processEnv);
  return {
    resolve({ conversationId, cwd }: Pick<EnvTarget, "conversationId" | "cwd">) {
      if (pilot !== undefined && conversationId === pilot.conversationId) {
        if (cwd === undefined || resolve(cwd) !== pilot.localCwd) {
          throw new Error(
            "Selected conversation cwd does not match the configured Pi Env workspace",
          );
        }
        return pilot.execution;
      }
      return new NodeExecutionEnv({ cwd: cwd ?? defaultCwd });
    },
    close() {
      pilot?.connection.close();
    },
  };
}
