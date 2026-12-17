# Resumable communication audio

Use the usual user or admin Bearer token. All paths below are relative to
`/gpt/communication`. The server derives account scope from the token.

| Method and path | Request | Success |
| --- | --- | --- |
| `POST /audio-uploads/:audioId` | JSON with `sha256`, `totalBytes`, `contentType`, `turnId` and `generation` | Current session, including the existing receipt if sealed |
| `GET /audio-uploads/:audioId` | Empty | Current session and any available recognition result |
| `HEAD /audio-uploads/:audioId` | Empty | `Upload-Offset`, `Upload-Length` and `Upload-Status`. Sealed sessions also expose `Audio-Receipt`, `Recognition-Id` and `Recognition-Status`. |
| `PUT /audio-uploads/:audioId` | Raw bytes as `application/octet-stream`, with `Upload-Offset` and `X-Chunk-Sha256` headers | JSON with the acknowledged `uploadOffset` |
| `POST /audio-uploads/:audioId/commit` | Empty. Send the existing Care funding headers when Care billing is enabled. | Sealed session with stable `audioReceipt` and `recognitionId` |
| `POST /turns/:turnId/interrupt` | JSON with `generation`, `opId` and optional `playedPrefix` | `revoked`, `opId` and `activeFloorGeneration` |

Use zero-based byte offsets, nonnegative integer generations and hex SHA-256
digests. Audio is limited to 3 MiB per session and 512 KiB per chunk, subject
to the configured dialect ASR provider's audio format and input limits. On
`409 UPLOAD_OFFSET_CONFLICT`, resume at the offset in the response. Retrying an
accepted chunk returns that chunk's original ACK, so use GET or HEAD for the
current offset if multiple sends are outstanding.

`recognitionStatus` is `queued`, `running`, `completed` or `failed` after
sealing. If a commit returns `queued`, retry commit to claim the same task.
Poll GET for a `running` task. A completed status includes `recognitionResult`.
A failed status includes `recognitionError`. The server only retries a claim
when provider execution did not begin.

Send `X-Turn-Id` and `X-Turn-Generation` together for turn-bound requests to
the existing dialect ASR, sentence generation, resegmentation, dialect
normalization, edit-phrase and speech endpoints. An interrupted generation
returns `409 TURN_REVOKED`; use the returned floor when starting a new
generation. The server does not abort upstream requests that already started,
so clients should also discard results received for a superseded generation.

The default store supports retry within one API process. Uploads expire after
30 minutes idle and sealed receipts after 24 hours, with expiry checked on
access. Process restarts clear upload sessions and turn floors. A shared
deployment needs a shared transactional upload adapter, a shared turn floor
and an ASR execution claim that survives process failure.
