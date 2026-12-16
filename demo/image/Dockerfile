# A public image for demos, to start a session with through "Your own image..." in the lobby. It shows off images of
# your own, and comes with everything the run sheet in demo/README.md uses, already in /workspace, plus programs that
# exercise the terminal (truecolor, box drawing, the mouse, fast redraws). Build it from the repo's root:
#   docker build --platform linux/amd64 -f demo/image/Dockerfile -t ghcr.io/<user>/teapartty-demo:1 .
# It has nothing of teapartty's own in it: the session brings its daemon at runtime. Nothing secret goes in, since
# anyone can pull it.
FROM debian:trixie-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates curl git less sudo zsh \
        btop cmatrix cowsay figlet fzf htop jq lazygit lolcat neovim ripgrep sl tmux toilet vim \
    && rm -rf /var/lib/apt/lists/*
# Odin, for the project: the same pinned release as the odin image.
COPY sandbox/toolchains/ /tmp/toolchains/
RUN bash /tmp/toolchains/install.sh odin && rm -rf /tmp/toolchains
# cowsay, lolcat, and sl install into /usr/games.
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games LANG=C.UTF-8 TERM=xterm-256color

# The session runs as the image's user, so the image says who that is: demo, with sudo. Its shell starts in
# /workspace (the daemon's SESSION_DIR for images of your own), which is ready here with the demo files.
RUN useradd --create-home --uid 1000 --user-group --shell /usr/bin/zsh demo \
    && echo "demo ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/demo && chmod 440 /etc/sudoers.d/demo \
    && mkdir /workspace && chown demo:demo /workspace
COPY --chown=demo:demo sandbox/zshrc /home/demo/.zshrc
COPY demo/image/motd /etc/motd
RUN echo 'cat /etc/motd' >> /home/demo/.zshrc

USER demo
WORKDIR /workspace
COPY --chown=demo:demo --chmod=755 demo/intro.sh demo/fizzbuzz.sh demo/test.sh demo/guess.sh /workspace/
# A small Odin project with a failing test and some history, for `odin test` and lazygit.
COPY --chown=demo:demo demo/image/project/ /workspace/project/
RUN cd /workspace/project \
    && git init -q -b main \
    && git -c user.name=teapartty -c user.email=demo@teapartty.app add README.md \
    && git -c user.name=teapartty -c user.email=demo@teapartty.app commit -q -m "Start the shopping cart" \
    && git -c user.name=teapartty -c user.email=demo@teapartty.app add cart.odin main.odin \
    && git -c user.name=teapartty -c user.email=demo@teapartty.app commit -q -m "Add totals and discounts" \
    && git -c user.name=teapartty -c user.email=demo@teapartty.app add cart_test.odin \
    && git -c user.name=teapartty -c user.email=demo@teapartty.app commit -q -m "Test the cart"

CMD ["zsh", "-l"]
