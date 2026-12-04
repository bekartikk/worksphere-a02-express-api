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

function isLoopbackIp(address) {
  if (isIP(address) === 4) return address.split(".")[0] === "127";
  return address.toLowerCase() === "::1";
}
export function resolveExpectedDatabaseIdentity({
  databaseName,
  roleName,
  serverAddress,
  serverPort,
  localInstanceId
}) {
  if (typeof databaseName !== "string" || databaseName.length === 0 || databaseName.trim() !== databaseName) {
    throw new Error("An exact expected database name is required.");
  }
  if (typeof roleName !== "string" || roleName.length === 0 || roleName.trim() !== roleName) {
    throw new Error("An exact expected database role is required.");
  }
  if (typeof serverAddress !== "string" || !isLoopbackIp(serverAddress)) {
    throw new Error("The expected PostgreSQL server address must be an exact loopback IP address.");
  }
  if (!Number.isInteger(serverPort) || serverPort < 1 || serverPort > 65535) {
    throw new Error("The expected PostgreSQL server port must be a valid TCP port.");
  }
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

export async function verifyDatabaseIdentity(client, expected) {
  const result = await client.query(IDENTITY_QUERY);
  const actual = result.rows?.[0];
  if (!actual || actual.database_name !== expected.databaseName || actual.role_name !== expected.roleName ||
      actual.server_address !== expected.serverAddress || actual.server_port !== expected.serverPort ||
      actual.instance_marker !== expected.instanceMarker) {
    throw new Error("Connected PostgreSQL destination identity did not match the provisioned local target.");
  }
  return actual;
}
