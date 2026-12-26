# weather-board（天気・防災・現場ボード）
## 裏方（api/）
`api/` は通知（警報・注意報、地震、朝の天気）と観測の記録（アメダスの毎時の値）を受け持つ Cloudflare Worker（weather-board-api）です。Cloudflare の Workers Builds でこのリポジトリをつなぎ、ルートディレクトリを `api` にすると、main への反映で自動公開されます。

裏方の窓口：通知（/api/push/*）、観測の記録（/api/stations・/api/amedas-history）、まとめ取得（/api/bundle）、Googleマップの短縮リンクの行き先（/api/maplink：保存しない）、交通（/api/traffic：JR北海道の地域ごとの状態のみ）、気象庁の平年値（/api/normals：過去の気象データ検索の日ごとの平年値を地点ごとに読んで保存）、今日のひとこと（/api/hitokoto：Cloudflare の設定に GEMINI_API_KEY が必要）、天気概況の3行要約（/api/overview：同じキーを使用、発表ごとに1回作成）、予報の当たり具合（/api/accuracy：毎日17時台に翌日の予報を保存して観測と比較）、雪かき予報の通知（Open-Meteo の降雪量、21時〜翌7時）。高速道路・空港の情報は各サイトの規約により取り込まず、公式サイトへのボタンだけを置いています。
