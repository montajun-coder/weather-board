# weather-board
## 裏方（api/）
`api/` は通知（警報・注意報、地震、朝の天気）と観測の記録（アメダスの毎時の値）を受け持つ Cloudflare Worker（weather-board-api）です。Cloudflare の Workers Builds でこのリポジトリをつなぎ、ルートディレクトリを `api` にすると、main への反映で自動公開されます。
