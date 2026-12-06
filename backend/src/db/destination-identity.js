import { isIP } from "node:net";

const INSTANCE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDENTITY_QUERY = `
  SELECT pg_catalog.current_database() AS database_name,
         current_user AS role_name,
         host(pg_catalog.inet_server_addr()) AS server_address,
         pg_catalog.inet_server_port() AS server_port,
         pg_catalog.shobj_description(database_record.oid, 'pg_database') AS instance_marker
  FROM pg_catalog.pg_database AS database_record
  WHERE database_record.datname = pg_catalog.current_database()
`;
const REMOTE_IDENTITY_QUERY = `
  SELECT pg_catalog.current_database() AS database_name,
         current_user AS role_name,
         pg_catalog.inet_server_port() AS server_port,
         pg_catalog.shobj_description(database_record.oid, 'pg_database') AS instance_marker
  FROM pg_catalog.pg_database AS database_record
  WHERE database_record.datname = pg_catalog.current_database()
`;
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isLoopbackIp(address) {
  if (isIP(address) === 4) return address.split(".")[0] === "127";
  return address.toLowerCase() === "::1";
}

function validateDatabaseName(databaseName) {
  if (typeof databaseName !== "string" || databaseName.length === 0 || databaseName.trim() !== databaseName) {
    throw new Error("An exact expected database name is required.");
  }
}

function validateRoleName(roleName) {
  if (typeof roleName !== "string" || roleName.length === 0 || roleName.trim() !== roleName) {
    throw new Error("An exact expected database role is required.");
  }
}

function validateServerPort(serverPort) {
  if (!Number.isInteger(serverPort) || serverPort < 1 || serverPort > 65535) {
    throw new Error("The expected PostgreSQL server port must be a valid TCP port.");
  }
}

export function resolveExpectedRemoteHostname(serverHostname) {
  if (typeof serverHostname !== "string" || serverHostname !== serverHostname.trim() ||
      serverHostname !== serverHostname.toLowerCase() || serverHostname.length > 253 ||
      serverHostname.endsWith(".") || isIP(serverHostname) !== 0) {
    throw new Error("An exact remote PostgreSQL hostname is required.");
  }
  const labels = serverHostname.split(".");
  if (labels.length < 2 || labels.some((label) => !DNS_LABEL_PATTERN.test(label)) ||
      serverHostname === "localhost" || serverHostname.endsWith(".localhost")) {
    throw new Error("An exact remote PostgreSQL hostname is required.");
  }
  if (isNeonPooledHostname(serverHostname)) {
    throw new Error("A direct Neon endpoint is required; pooled Neon endpoints are not supported.");
  }
  return serverHostname;
}

function isNeonPooledHostname(hostname) {
  const labels = hostname.split(".");
  return labels.length >= 3 && labels.at(-2) === "neon" && labels.at(-1) === "tech" &&
    labels[0].endsWith("-pooler");
}

export function resolveExpectedDatabaseIdentity({
  databaseName,
  roleName,
  serverAddress,
  serverPort,
  localInstanceId
}) {
  validateDatabaseName(databaseName);
  validateRoleName(roleName);
  if (typeof serverAddress !== "string" || !isLoopbackIp(serverAddress)) {
    throw new Error("The expected PostgreSQL server address must be an exact loopback IP address.");
  }
  validateServerPort(serverPort);
  if (typeof localInstanceId !== "string" || !INSTANCE_ID_PATTERN.test(localInstanceId)) {
    throw new Error("A provisioned local PostgreSQL instance identity is required.");
  }
  return Object.freeze({
    databaseName,
    roleName,
    serverAddress,
    serverPort,
    instanceMarker: `worksphere-local-instance:v1:${localInstanceId.toLowerCase()}`
  });
}

export function resolveExpectedRemoteDatabaseIdentity({
  databaseName,
  roleName,
  serverHostname,
  serverPort,
  remoteInstanceId
}) {
  validateDatabaseName(databaseName);
  validateRoleName(roleName);
  resolveExpectedRemoteHostname(serverHostname);
  validateServerPort(serverPort);
  if (typeof remoteInstanceId !== "string" || !INSTANCE_ID_PATTERN.test(remoteInstanceId)) {
    throw new Error("A provisioned remote PostgreSQL instance identity is required.");
  }
  return Object.freeze({
    databaseName,
    roleName,
    serverHostname,
    serverPort,
    instanceMarker: `worksphere-remote-instance:v1:${remoteInstanceId.toLowerCase()}`
  });
}

export function resolveExpectedDatabaseIdentityFromEnvironment({
  databaseName,
  roleName,
  source = process.env
} = {}) {
  return resolveExpectedDatabaseIdentity({
    databaseName: databaseName ?? source.WORKSPHERE_EXPECTED_DATABASE,
    roleName: roleName ?? source.WORKSPHERE_EXPECTED_MIGRATION_ROLE,
    serverAddress: source.WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS,
    serverPort: Number(source.WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT),
    localInstanceId: source.WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID
  });
}

export function resolveExpectedRemoteDatabaseIdentityFromEnvironment({
  databaseName,
  roleName,
  source = process.env
} = {}) {
  if (typeof source.WORKSPHERE_EXPECTED_REMOTE_HOSTNAME !== "string" ||
      source.WORKSPHERE_EXPECTED_REMOTE_HOSTNAME.length === 0) {
    throw new Error("Set WORKSPHERE_EXPECTED_REMOTE_HOSTNAME to the exact remote PostgreSQL hostname.");
  }
  const rawPort = source.WORKSPHERE_EXPECTED_REMOTE_SERVER_PORT;
  const serverPort = typeof rawPort === "string" && /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
  return resolveExpectedRemoteDatabaseIdentity({
    databaseName: databaseName ?? source.WORKSPHERE_EXPECTED_REMOTE_DATABASE,
    roleName: roleName ?? source.WORKSPHERE_EXPECTED_REMOTE_MIGRATION_ROLE,
    serverHostname: source.WORKSPHERE_EXPECTED_REMOTE_HOSTNAME,
    serverPort,
    remoteInstanceId: source.WORKSPHERE_EXPECTED_REMOTE_INSTANCE_ID
  });
}

async function verifyIdentity(client, expected, targetDescription) {
  const result = await client.query(IDENTITY_QUERY);
  const actual = result.rows?.[0];
  if (!actual || actual.database_name !== expected.databaseName || actual.role_name !== expected.roleName ||
      actual.server_address !== expected.serverAddress || actual.server_port !== expected.serverPort ||
      actual.instance_marker !== expected.instanceMarker) {
    throw new Error(`Connected PostgreSQL destination identity did not match the provisioned ${targetDescription} target.`);
  }
  return actual;
}

export function verifyDatabaseIdentity(client, expected) {
  return verifyIdentity(client, expected, "local");
}

export function verifyRemoteDatabaseIdentity(client, expected) {
  return client.query(REMOTE_IDENTITY_QUERY).then((result) => {
    const actual = result.rows?.[0];
    if (!actual || actual.database_name !== expected.databaseName || actual.role_name !== expected.roleName ||
        actual.server_port !== expected.serverPort || actual.instance_marker !== expected.instanceMarker) {
      throw new Error("Connected PostgreSQL destination identity did not match the provisioned remote target.");
    }
    return actual;
  });
}
