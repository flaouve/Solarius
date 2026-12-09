FROM fedora:41

RUN dnf -y install \
    gcc \
    gcc-c++ \
    make \
    pkgconf-pkg-config \
    webkit2gtk4.1-devel \
    gtk3-devel \
    librsvg2-devel \
    libudev-devel \
    hidapi-devel \
    openssl-devel \
    patchelf \
    fuse \
    nodejs \
    npm \
    curl \
    git \
    && dnf clean all \
    && npm install -g pnpm

ENV RUSTUP_HOME=/opt/rust/rustup \
    CARGO_HOME=/opt/rust/cargo \
    PATH="/opt/rust/cargo/bin:${PATH}"

RUN mkdir -p /opt/rust/rustup /opt/rust/cargo \
    && curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
       | sh -s -- -y --no-modify-path --default-toolchain stable --component clippy,rustfmt \
    && cargo install tauri-cli --version "^2" --locked \
    && chmod -R a+rX /opt/rust \
    && mkdir -p /cache/cargo/registry /cache/cargo/git /cache/target /cache/pnpm-store \
    && chmod -R 0777 /cache

WORKDIR /workspace
