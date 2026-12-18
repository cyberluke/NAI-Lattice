// NAI-Lattice shared TypeScript NAF/1 client (`@cyberluke/nai-lattice-client`).
// Public export surface. Protocol source of truth: protos/naf/protocol.proto.
export {
  NafClient, NafError,
  defaultPipePaths, defaultPipePathsAsync,
  type NafClientOptions, type DispatchResult,
} from './client.js';
export {
  encodeWireFrame, decodeWireFrame, parseFrames, FrameError, MAX_FRAME_BYTES,
} from './frame.js';
export {
  FRAME_MAGIC, KindType,
  encodeEnvelope, decodeEnvelope,
  encodeHandshakeRequest, decodeHandshakeResponse,
  type EnvelopeDesc, type RequestDesc, type ResponseDesc, type FrameDesc,
  type HandshakeResponseDesc, type CapabilityDesc, type HealthDesc,
} from './wire.js';
export { crc32c } from './crc32c.js';
export { blake3, blake3Hex } from './blake3.js';