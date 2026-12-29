#!/usr/bin/env bash
# Gera o pacote RPM noarch do ShellDeck a partir do HEAD do repositório git.
set -euo pipefail

ROOT_DIR=$(dirname "$(dirname "$(readlink -f "$0")")")
SPEC="$ROOT_DIR/packaging/gnome-shell-extension-shelldeck.spec"
VERSION=$(awk '/^Version:/ {print $2; exit}' "$SPEC")
OUT_DIR="$ROOT_DIR/dist"
TOPDIR=$(mktemp -d /tmp/shelldeck-rpmbuild.XXXXXX)
trap 'rm -rf "$TOPDIR"' EXIT

mkdir -p "$TOPDIR"/{BUILD,BUILDROOT,RPMS,SOURCES,SPECS,SRPMS} "$OUT_DIR"

echo "==> Empacotando código-fonte (shelldeck-${VERSION}.tar.gz)..."
git -C "$ROOT_DIR" archive --format=tar.gz --prefix="shelldeck-${VERSION}/" \
    -o "$TOPDIR/SOURCES/shelldeck-${VERSION}.tar.gz" HEAD -- . ':!dist'
cp "$SPEC" "$TOPDIR/SPECS/"

echo "==> Compilando RPM via rpmbuild..."
rpmbuild --define "_topdir $TOPDIR" -bb "$TOPDIR/SPECS/$(basename "$SPEC")"

rm -f "$OUT_DIR"/gnome-shell-extension-shelldeck-*.rpm
cp -a "$TOPDIR"/RPMS/noarch/gnome-shell-extension-shelldeck-*.rpm "$OUT_DIR/"

RPM_FILE=$(ls -1 "$OUT_DIR"/gnome-shell-extension-shelldeck-*.rpm | head -n 1)
echo "==> RPM gerado com sucesso: $RPM_FILE"
ls -lh "$RPM_FILE"
