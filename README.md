# Orphestra Release QC (GitHub Action)

Zero-dependency, zero-upload CI header & lossless sanity audit for `.wav` (RIFF & RF64, including `WAVE_FORMAT_EXTENSIBLE` `wValidBitsPerSample`), `.flac`, `.mp3`, `.mp4`, `.mov`, and `.m4a` release assets.

```yaml
- uses: einsteingpt/orphestra-release-qc@v1.0.0
  with:
    path: ./masters
    min_wav_bits: "24"
    min_sample_rate: "44100"
    fail_on_warning: "true"
```

Full spectral fake-MP3 detection, BS.1770-4 LUFS/dBTP metering, and C2PA provenance checks live free at [orphestra.io/tools/lossless-wav-checker](https://orphestra.io/tools/lossless-wav-checker?utm_source=github_action).
