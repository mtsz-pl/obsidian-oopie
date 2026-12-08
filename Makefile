VAULT ?= ../Obsidian/Mateusz
PLUGIN_DIR := $(VAULT)/.obsidian/plugins/oopie
.DEFAULT_GOAL := all

.PHONY: clean deps check build deploy all

clean:
	rm -rf node_modules

deps:
	npm ci

check:
	npm run check

build:
	npm run build

deploy:
	mkdir -p "$(PLUGIN_DIR)"
	cp main.js manifest.json styles.css "$(PLUGIN_DIR)/"

all: clean deps build deploy
