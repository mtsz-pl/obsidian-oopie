VAULT ?= ../Obsidian/Mateusz
PLUGIN_DIR := $(VAULT)/.obsidian/plugins/oopie
.DEFAULT_GOAL := all

.PHONY: build deploy all

build:
	npm run build

deploy:
	mkdir -p "$(PLUGIN_DIR)"
	cp main.js manifest.json styles.css "$(PLUGIN_DIR)/"

all: build deploy
