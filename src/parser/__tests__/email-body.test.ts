import { extractReadableBody, htmlToText, isRawMimeSource, normalizeEmailBody } from '../email-body';

describe('email body decoding', () => {
  test('excludes headers, DKIM timestamps and quoted-printable soft line breaks', () => {
    const raw = `Return-path: <202612261715309d46eff5d1c542cd973445875a90p0na@bounces.amazon.com>
From: "Shop" <shipment-tracking@example.com>
Subject: Shipped 1 item: Household Supplies
DKIM-Signature: a=rsa-sha256; t=1798327473; x=1798759473; b=abc
MIME-Version: 1.0
Content-Type: multipart/alternative; boundary="b1"

--b1
Content-Type: text/plain; charset=UTF-8
Content-Transfer-Encoding: quoted-printable

Your package was shipped!
Track: https://example.com/r?M=3Durn:rtn:msg:202612261715309=
d46eff5d1c542cd973445875a90p0na
--b1
Content-Type: text/html; charset=UTF-8

<html><body><p>Your package was <b>shipped</b>!</p></body></html>
--b1--
`;
    expect(isRawMimeSource(raw)).toBe(true);
    const text = extractReadableBody(raw);
    expect(text).toContain('Your package was shipped!');
    expect(text).toContain('202612261715309d46eff5d1c542cd973445875a90p0na');
    expect(text).not.toContain('Return-path');
    expect(text).not.toContain('DKIM-Signature');
    expect(text).not.toContain('1798327473');
    expect(text).not.toContain('<b>');
  });

  test('decodes quoted-printable bytes and base64 HTML', () => {
    const html = Buffer.from('<p>Package&nbsp;delivered &#8212; front door</p>', 'utf8').toString('base64');
    const raw = `From: shop@example.com
Content-Type: text/html; charset=UTF-8
Content-Transfer-Encoding: base64

${html}`;
    expect(extractReadableBody(raw)).toBe('Package delivered - front door');
  });

  test('strips HTML-only message markup and service entities', () => {
    expect(htmlToText('<style>.x{color:red}</style><p>Delivered&#847; &zwnj; &nbsp; today</p>')).toBe('Delivered today');
  });

  test('plain bodies pass through unchanged', () => {
    expect(normalizeEmailBody('Track your package 94001118995600012345.')).toBe('Track your package 94001118995600012345.');
    expect(isRawMimeSource('Track your package')).toBe(false);
  });

  test('treats a header-only malformed message as headers, not readable body', () => {
    const raw = `Return-path: <202612261715309d46eff5d1c542cd973445875a90p0na@bounces.amazon.com>
DKIM-Signature: a=rsa-sha256; t=1798327473; b=abc
From: "Shop" <shipment-tracking@example.com>
Subject: Shipped 1 item: Household Supplies
MIME-Version: 1.0
Content-Type: text/plain; charset=UTF-8`;
    expect(isRawMimeSource(raw)).toBe(true);
    expect(extractReadableBody(raw)).toBe('');
    expect(normalizeEmailBody(raw)).toBe('');
  });
});
