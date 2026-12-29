#!/usr/bin/env bash
# cert-expiry-check: fails when a served certificate is close to expiry, invalid or unreachable
# (#479). It reads the certificate each host actually serves on :443 — no cluster access — and
# lists a host as RENEW when it has less than CERT_MIN_DAYS (default 21) left, when its chain or
# hostname does not verify (ingress-nginx serving its fake certificate after a lost Secret, or a
# staging issuer), or when nothing answers. cert-manager renews 30 days before expiry, so a host
# under 21 days has an overdue renewal: follow runbooks/certificate-renewal.md.
#
# Usage: cert-expiry-check.sh <host>...
# Test-only overrides: CERT_CONNECT (host:port to dial instead of <host>:443) and CERT_CA_FILE
# (trust anchor instead of the system store).
set -uo pipefail

min_days="${CERT_MIN_DAYS:-21}"
if [ "$#" -eq 0 ]; then
  echo "usage: $0 <host>..." >&2
  exit 2
fi

ca_args=()
if [ -n "${CERT_CA_FILE:-}" ]; then ca_args=(-CAfile "$CERT_CA_FILE"); fi

failed=0
for host in "$@"; do
  connect="${CERT_CONNECT:-$host:443}"
  # -verify_return_error makes the handshake fail on a bad chain or a name mismatch, so no
  # certificate reaches x509 and the host is listed; an unreachable host yields no certificate too.
  if cert="$(echo | timeout 30 openssl s_client -connect "$connect" -servername "$host" \
    -verify_hostname "$host" -verify_return_error "${ca_args[@]}" 2>/dev/null |
    openssl x509 2>/dev/null)" && [ -n "$cert" ]; then
    end="$(openssl x509 -noout -enddate <<<"$cert")"
    if openssl x509 -noout -checkend $((min_days * 86400)) <<<"$cert" >/dev/null; then
      echo "OK $host ${end#notAfter=}"
      continue
    fi
    echo "RENEW $host ${end#notAfter=} (under $min_days days left)"
  else
    echo "RENEW $host (unreachable, or the certificate does not verify)"
  fi
  failed=1
done

if [ "$failed" -ne 0 ]; then
  echo "::error::A meetings certificate needs attention: follow runbooks/certificate-renewal.md"
fi
exit "$failed"
