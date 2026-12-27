/** Opt-in API. Importing it starts no listener and grants no projects. */
export { registerRemoteProject, grantRemoteDevice, revokeRemoteDevice } from './remote/access.js';
export { normalizeRemoteOrigin } from './remote/origin.js';
export { createRemoteReadHandler } from './remote/http.js';
export {
  readRemoteProject,
  type RemoteReadConfig,
  type RemoteReadRequest,
  type RemoteReadResponse,
  type RemoteObservation,
} from './remote/reader.js';
