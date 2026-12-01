package site

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

// TopicNames are the forum topics of the owner's Telegram group, with the variable that holds each one's id.
var TopicNames = []struct{ Name, Env string }{
	{"Visits", "TELEGRAM_VISITS_TOPIC"},
	{"Messages", "TELEGRAM_MESSAGES_TOPIC"},
}

// EnsureTopics makes the group's forum topics ("Visits" and "Messages") through createForumTopic when they do
// not exist yet, and writes one line per topic to out: "TELEGRAM_VISITS_TOPIC=<id>". A topic exists when its
// variable is set (have) or when an earlier run recorded it in dataDir/telegram-topics.json; the Bot API has
// no way to list topics. The bot must be an administrator of the group with "Manage topics". Nothing printed
// or returned holds the token.
func EnsureTopics(ctx context.Context, client *http.Client, base, token, chat, dataDir string, have map[string]string, out io.Writer) error {
	if base == "" {
		base = "https://api.telegram.org"
	}
	if client == nil {
		client = http.DefaultClient
	}
	record := filepath.Join(dataDir, "telegram-topics.json")
	known := map[string]string{} // topic name -> id
	if b, err := os.ReadFile(record); err == nil {
		json.Unmarshal(b, &known)
	}
	for _, t := range TopicNames {
		if id := strings.TrimSpace(have[t.Env]); id != "" {
			known[t.Name] = id
		}
		if known[t.Name] != "" {
			fmt.Fprintf(out, "%s=%s  (%s, exists)\n", t.Env, known[t.Name], t.Name)
			continue
		}
		form := url.Values{"chat_id": {chat}, "name": {t.Name}}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/bot"+token+"/createForumTopic", strings.NewReader(form.Encode()))
		if err != nil {
			return errors.New("telegram: could not build the request")
		}
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		res, err := client.Do(req)
		if err != nil {
			var ue *url.Error
			if errors.As(err, &ue) { // the URL holds the token
				err = ue.Err
			}
			return fmt.Errorf("telegram: %w", err)
		}
		var body struct {
			OK          bool   `json:"ok"`
			Description string `json:"description"`
			Result      struct {
				ID int64 `json:"message_thread_id"`
			} `json:"result"`
		}
		json.NewDecoder(io.LimitReader(res.Body, 1<<16)).Decode(&body)
		res.Body.Close()
		if !body.OK || body.Result.ID == 0 {
			d := strings.ReplaceAll(body.Description, token, "…")
			return fmt.Errorf("telegram: creating the topic %q failed (status %d) %s; the bot must be an administrator with \"Manage topics\" in a group with topics on", t.Name, res.StatusCode, strings.TrimSpace(d))
		}
		known[t.Name] = fmt.Sprint(body.Result.ID)
		fmt.Fprintf(out, "%s=%s  (%s, created)\n", t.Env, known[t.Name], t.Name)
		if b, err := json.Marshal(known); err == nil {
			os.MkdirAll(dataDir, 0o755)
			os.WriteFile(record, b, 0o600)
		}
	}
	return nil
}
