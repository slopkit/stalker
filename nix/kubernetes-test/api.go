// The middle service: Go, called by web, calls store. It knows nothing of traces.
package main

import (
	"fmt"
	"io"
	"net/http"
	"os"
)

//go:noinline
func burnGo(n int) (sum int) {
	for i := 0; i < n; i++ {
		sum += i % 7
	}
	return sum
}

func main() {
	http.HandleFunc("/api", func(w http.ResponseWriter, r *http.Request) {
		req, _ := http.NewRequestWithContext(r.Context(), "GET", os.Getenv("STORE")+"/store", nil)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		defer res.Body.Close()
		body, _ := io.ReadAll(res.Body)
		fmt.Fprintf(w, "api(%s)", body)
	})
	http.HandleFunc("/burn", func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, burnGo(2_000_000_000)) })
	if err := http.ListenAndServe(":8080", nil); err != nil {
		panic(err)
	}
}
