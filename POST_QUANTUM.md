# Post-Quantum Cryptography Roadmap

This is the central roadmap for preparing Parse Server for post-quantum cryptography (PQC). It lists what Parse Server needs to change, what it depends on upstream, and suggestions for deployments. Items are checked off as they land, with a link to the pull request.

Last reviewed: 2026-12-05

## Exposure

A cryptographically relevant quantum computer would break RSA and elliptic-curve cryptography. Symmetric cryptography such as AES-256, SHA-256, HMAC and bcrypt stays adequate. This creates two threats:

- **Harvest now, decrypt later:** traffic recorded today is decrypted later. This affects TLS key exchange and matters now. The fix is hybrid key exchange with ML-KEM (`X25519MLKEM768`) in TLS 1.3.
- **Forgery:** classical signatures can be forged once such a computer exists. RSA and ECDSA signatures must be replaced by ML-DSA before then.

Parse Server's own code does no key exchange and no signing. Its exposure is:

| Area | Today | Threat | Who acts first |
| --- | --- | --- | --- |
| Client traffic to Parse Server | TLS at the reverse proxy or load balancer; Parse Server listens on HTTP | Harvest now, decrypt later | Deployment |
| Outbound connections (databases, Redis, LDAP, webhooks, identity providers, push) | TLS by Node.js; Parse Server sets no TLS options | Harvest now, decrypt later | Node.js version and remote service |
| Sign in with Apple, Google, Facebook (Limited Login), Keycloak | `RS256` ID tokens, verified with `jsonwebtoken` and `jwks-rsa` | Forgery | Identity provider, then Parse Server |
| Game Center sign-in | RSA certificate and signature, parsed with `node-forge` | Forgery | Apple, then Parse Server |
| Push authentication (`@parse/push-adapter`) | `ES256` (APNs), `RS256` (FCM) | Forgery; harvest now on classical TLS | Apple and Google, then push adapter |
| Web Push payloads (`@parse/push-adapter`) | ECDH P-256 encryption (RFC 8291) | Harvest now, decrypt later | Web Push standard |

## Parse Server

### Now

- [ ] Add a security check that warns when the Node.js runtime cannot negotiate `X25519MLKEM768`; `tls.createSecureContext({ ecdhCurve: 'X25519MLKEM768' })` throws on OpenSSL 3.0.
- [ ] Update `.nvmrc` from Node.js 20 to Node.js 24.
- [ ] Replace `node-forge` in the Game Center adapter with Node.js `X509Certificate` and `crypto.verify`, so that non-RSA certificates can be verified. `node-forge` parses RSA keys only.
- [ ] Move ID token verification of the Apple, Google, Facebook and Keycloak adapters to `jose`, with a per-provider list of allowed algorithms that defaults to `RS256`. `jsonwebtoken` and `jwks-rsa` cannot verify ML-DSA. Error messages change, so release this in Parse Server 10.
- [ ] Publish the [deployment suggestions](#deployments) in the Parse Server guide.

### Parse Server 10 (2027)

- [ ] Drop Node.js 20 and raise the Node.js 22 minimum to 22.20.0, the first version that bundles OpenSSL 3.5. Update the CI jobs accordingly.
- [ ] Release the `jose`-based ID token verification; accept ML-DSA only where the runtime supports it (Node.js 24.7+).

### Parse Server 11 (2028)

- [ ] Require Node.js 24 and accept ML-DSA tokens without runtime detection.

### When upstream moves

- [ ] An identity provider publishes ML-DSA keys (key type `AKP` in its JWKS): allow `ML-DSA-44`, `ML-DSA-65` and `ML-DSA-87` for that provider.
- [ ] An identity provider has completed its move to ML-DSA: stop accepting `RS256` for that provider.
- [ ] Apple moves Game Center identity verification off RSA: accept the new algorithm, then stop accepting RSA certificates.
- [ ] Apple or Google offer post-quantum push authentication: update `@parse/push-adapter`.
- [ ] A post-quantum Web Push encryption standard exists: update `@parse/push-adapter`.

## Upstream

Checked items are available.

- [x] Node.js bundles OpenSSL 3.5 and offers `X25519MLKEM768` by default: 22.20.0, 24.5.0, 26.0.0
- [x] Node.js supports ML-DSA in Web Crypto: 24.7.0, 26.0.0
- [x] `jose` supports ML-DSA ([RFC 9964](https://www.rfc-editor.org/rfc/rfc9964.html)): 6.1.0
- [ ] `jsonwebtoken` and `jwks-rsa` support ML-DSA (no plans; [auth0/node-jwks-rsa#511](https://github.com/auth0/node-jwks-rsa/issues/511))
- [ ] Apple, Google or Facebook sign ID tokens with ML-DSA (no date announced)
- [ ] Keycloak signs tokens with ML-DSA ([keycloak/keycloak#43690](https://github.com/keycloak/keycloak/issues/43690))
- [ ] Apple: post-quantum Game Center signatures, hybrid TLS on all APNs production servers, post-quantum APNs provider tokens
- [ ] Google: post-quantum service account tokens for FCM (Cloud IAM, planned for 2028)
- [ ] MongoDB: documented hybrid TLS support
- [ ] Web Push: post-quantum payload encryption standard

## Deployments

The following list is a suggestion for orientation. It covers deployment settings outside Parse Server, which need no Parse Server change.

- TLS 1.3 with `X25519MLKEM768` at the TLS terminator. It is on by default on Google Cloud load balancers, CloudFront, Cloudflare, Azure Front Door, and nginx with OpenSSL 3.5. AWS ALB and NLB need a `*-PQ-2025-09` security policy, which only the AWS console sets by default.
- Node.js 22.20+, 24 or 26. Official binaries bundle OpenSSL 3.5; distribution builds need a system OpenSSL 3.5. The official Parse Server Docker image already qualifies.
- A private network for the hop from the TLS terminator to Parse Server, or TLS termination there with OpenSSL 3.5.
- PostgreSQL 18 with `X25519MLKEM768` in `ssl_groups`; MongoDB on OpenSSL 3.5, or a private network.
- No classical-only `ecdhCurve` in operator TLS options, such as `databaseOptions`, the LDAP adapter's `tlsOptions` or Redis socket options; such a value replaces the default groups that include `X25519MLKEM768`.
- Rotation of long-lived secrets once all hops use hybrid key exchange: master key, read-only master key, maintenance key, webhook key and OAuth client secrets.
- No long-lived secrets in Web Push payloads.

## Milestones

| Date | Milestone |
| --- | --- |
| Apr 2027 | Node.js 22 end of life |
| 2027 | Parse Server 10 |
| Apr 2028 | Node.js 24 end of life |
| 2028 | Parse Server 11; Google targets post-quantum Cloud IAM tokens |
| End of 2030 | NIST deprecates quantum-vulnerable public-key algorithms; US high-value federal systems use PQC key establishment; EU high-risk use cases migrated |
| End of 2031 | US high-value federal systems use PQC signatures |
| 2035 | NIST disallows quantum-vulnerable public-key algorithms; EU and UK migration targets |

## References

- [NIST IR 8547](https://csrc.nist.gov/pubs/ir/8547/final): transition to post-quantum cryptography standards
- [Executive Order 14412](https://www.whitehouse.gov/presidential-actions/2026/06/securing-the-nation-against-advanced-cryptographic-attacks/): US federal deadlines
- [EU roadmap](https://digital-strategy.ec.europa.eu/en/library/coordinated-implementation-roadmap-transition-post-quantum-cryptography): coordinated implementation roadmap for the PQC transition
- [RFC 9964](https://www.rfc-editor.org/rfc/rfc9964.html): ML-DSA for JOSE and COSE
- [Google Cloud](https://cloud.google.com/blog/products/identity-security/moving-to-post-quantum-cryptography-how-enterprises-can-prepare-now): moving to post-quantum cryptography
- [AWS](https://aws.amazon.com/security/post-quantum-cryptography/): post-quantum cryptography
