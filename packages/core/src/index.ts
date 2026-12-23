/**
 * Twilio Agent Connect - Core Package
 *
 * This is the main entry point for the Twilio Agent Connect.
 * It provides the core functionality for building intelligent agents
 * that integrate with Twilio's communication infrastructure.
 */

// Main TAC class
export { TAC } from './lib/tac';
export type {
  MessageReadyCallback,
  InterruptCallback,
  ConversationEndedCallback,
  TACOptions,
} from './lib/tac';

// Configuration management
export { TACConfig, callEventPathFor } from './lib/config';
export { createTACInstanceCache, TACBuildBackoffError } from './lib/tac-instance-cache';
export type {
  TACInstanceCache,
  TACInstanceCacheOptions,
  TACInstanceCacheWarmResult,
  TACConfigurationResult,
  SignatureCheck,
} from './lib/tac-instance-cache';

// Logger
export { createLogger } from './lib/logger';
export type { Logger } from './lib/logger';

// Analytics
export { trackEvent, shutdownAnalytics } from './lib/analytics';

// API clients
export { BaseClient } from './clients/base';
export { MemoryClient } from './clients/memory';
export { ConversationClient } from './clients/conversation';
export { KnowledgeClient } from './clients/knowledge';

// Channel implementations
export { BaseChannel } from './channels/base';
export type { BaseChannelEvents, BaseChannelOptions } from './channels/base';

export { MessagingChannel } from './channels/messaging';
export type { MessagingChannelConfig, MessagingChannelEvents } from './channels/messaging';

export { SMSChannel } from './channels/sms';

export { RCSChannel } from './channels/rcs';

export { WhatsAppChannel } from './channels/whatsapp';

export { ChatChannel } from './channels/chat';
export type { ChatChannelConfig, InitiateChatConversationOptions } from './channels/chat';

export { VoiceChannel } from './channels/voice';
export type {
  VoiceChannelEvents,
  VoiceChannelConfig,
  InboundCallTwimlHandler,
  CallEndedHandler,
  CallStatusHandler,
  AmdHandler,
  RecordingHandler,
  DtmfEvent,
  DtmfHandler,
  StreamTask,
} from './channels/voice';

// Voice provider abstraction
export { VoiceProvider, VoiceProviderConfig } from './channels/voice/provider';
export { rejectUnconfiguredInboundCall } from './channels/voice/inbound-allowlist';

// ConversationRelay provider — the default VoiceChannel provider
export {
  ConversationRelayProvider,
  ConversationRelayProviderConfig,
} from './channels/voice/conversation-relay';
export type { ConversationRelayProviderConfigOptions } from './channels/voice/conversation-relay';

// Media Streams — the `<Connect><Stream>` TwiML shared by Media Streams
// providers, plus the providers themselves
export {
  generateStreamTwiml,
  TwiMLBuilderMediaStreams,
  MediaStreamsProviderConfig,
  MediaStreamsOpenAIProvider,
  MediaStreamsOpenAIProviderConfig,
  MediaStreamsOpenAICallState,
  OPENAI_USER_AGENT,
  OpenAIRealtimeProvider,
  OpenAIRealtimeProviderConfig,
  TWILIO_AUDIO_FORMAT_FOR_REALTIME,
  GPTLiveProvider,
  GPTLiveProviderConfig,
  TWILIO_AUDIO_FORMAT_FOR_GPT_LIVE,
  GPT_LIVE_SESSION_ID_METADATA_KEY,
} from './channels/voice/media-streams';
export type {
  BuildStreamTwiMLInputs,
  MediaStreamsTwiMLBuilderConfig,
  MediaStreamsProviderConfigOptions,
  MediaStreamsOpenAIProviderConfigOptions,
  OpenAIRealtimeProviderConfigOptions,
  GPTLiveProviderConfigOptions,
} from './channels/voice/media-streams';

// Log redaction utilities
export {
  maskPhone,
  maskEmail,
  maskAddress,
  scrubPii,
  scrubObject,
  redactTwimlParameters,
} from './util/log-redaction';

// Error log fields helper
export { errorLogFields } from './util/error-log-fields';

// Studio handoff URL helpers
export { studioExecutionsUrl, studioVoiceHandoffUrl } from './util/handoff-urls';

// Conversation Intelligence processor
export { OperatorResultProcessor } from './lib/operator-result-processor';

// TAC Memory Response wrapper
export { TACMemoryResponse } from './lib/tac-memory-response';

// Conversation session helpers
export { conversationMetadata } from './lib/conversation-session-helpers';

// Adapter utilities
export { MemoryPromptBuilder } from './adapters/prompt-builder';
export type { AdapterOptions } from './adapters/options';

// Re-export types for convenience
export * from './types/index';
