declare module 'acme-client' {
  export interface AcmeClient {
    createAccount(options: { termsOfServiceAgreed: boolean; contact: string[] }): Promise<{ key: unknown }>;
    createOrder(options: { identifiers: { type: string; value: string }[] }): Promise<unknown>;
    getAuthorizations(order: unknown): Promise<unknown[]>;
    getChallengeKeyAuthorization(challenge: unknown): Promise<string>;
    verifyChallenge(authz: unknown, challenge: unknown): Promise<void>;
    completeChallenge(challenge: unknown): Promise<void>;
    waitForValidStatus(challenge: unknown): Promise<void>;
    finalizeOrder(order: unknown, csr: Buffer): Promise<unknown>;
    getCertificate(order: unknown): Promise<string>;
  }

  export const acme: {
    openssl: {
      createCsr(options: { commonName: string; altNames?: string[] }): Promise<[Buffer, Buffer]>;
    };
  };

  export class Client {
    constructor(options: {
      directoryUrl: string;
      accountKey: string | Buffer;
      accountUrl?: string;
    });
    createAccount(options: { termsOfServiceAgreed: boolean; contact: string[] }): Promise<{ key: unknown }>;
    getAccountUrl(): string;
    createOrder(options: { identifiers: { type: string; value: string }[] }): Promise<unknown>;
    getAuthorizations(order: unknown): Promise<unknown[]>;
    getChallengeKeyAuthorization(challenge: unknown): Promise<string>;
    verifyChallenge(authz: unknown, challenge: unknown): Promise<void>;
    completeChallenge(challenge: unknown): Promise<void>;
    waitForValidStatus(challenge: unknown): Promise<void>;
    finalizeOrder(order: unknown, csr: Buffer): Promise<unknown>;
    getCertificate(order: unknown): Promise<string>;
  }

  const _default: {
    Client: typeof Client;
    acme: typeof acme;
    directory: unknown;
    crypto: unknown;
    forge: unknown;
    axios: unknown;
    setLogger: unknown;
  };
  export default _default;
}

