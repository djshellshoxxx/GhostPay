# Permit donor excerpt provenance clarification

The original source-review artifacts are preserved unchanged. Independent specification review identified two metadata clarifications before publication:

- `review/permit-test-candidate.json` field `source.test_sha256`, `c1cae67aebfc9f29e63bbe66cc6098a88e8261497d4990e6baed1ace197ecc58`, hashes the extracted test **without the final LF**. The raw saved `review/permit-donor-test.txt` file includes that LF and hashes to `48572433a7c16927e89668ff829368a0e4bbc08467017aa2a4cf87e0c3900f3f`.
- The saved fixture excerpt covers donor lines **407–459 inclusive**. The original metadata's end line 460 includes the following test declaration, which is not in the saved excerpt. The saved fixture bytes and SHA-256 `bd4070d1fdf310dfe3a31542137d77e89cc9a3a75cf13b08dc58f285d1fd7ac1` are correct.

These corrections change no donor, current test, production code, assertion or qualification result. The canonical source remains `371d235c3e5926014c00e027196b6aa567ea1b82:apps/web/src/lib/payExec.test.ts`, blob `e9463157d9628cba6027f7abb61f284127dfadaf`. See the independent `qualification/permit/REFERENCE_PROOF.json` for direct byte comparisons.
