
name: Sync Bane NOR & Emissions

on:
  schedule:
    - cron: "*/15 * * * *"
  workflow_dispatch: {}

permissions:
  contents: write

concurrency:
  group: banenor-sync
  cancel-in-progress: true

jobs:
  sync:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: "22"

      - name: Update banenor.json (with incoming train links)
        env:
          BANENOR_SIRI_URL: ${{ secrets.BANENOR_SIRI_URL || vars.BANENOR_SIRI_URL }}
          ENTUR_CLIENT_NAME: privat-aneby-togstatus
        run: |
          if [ -z "$BANENOR_SIRI_URL" ]; then
            echo "BANENOR_SIRI_URL ikke satt – bruker standard URL i skriptet."
          fi
          node .github/scripts/update-banenor.mjs

      - name: Update emissions-daily.json
        env:
          ENTUR_CLIENT_NAME: privat-aneby-togstatus
        run: node .github/scripts/update-emissions.mjs

      - name: Commit and push changes
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add banenor.json emissions-daily.json
          if git diff --staged --quiet; then
            echo "Ingen endringer å committe."
          else
            git commit -m "chore: sync banenor.json and emissions-daily.json"
            git push
          fi
