#!/bin/bash
# Shared release script: keep .github/scripts/ identical in absplus, meshtastic-plus, todorant, quilcast and raincity. Repo values come from env.
# Attaches files to the release <tag> on git.borodutch.com and to the same release on the GitHub mirror, replacing files
# of the same name. Releases don't mirror, and download links (the site, F-Droid's Binaries) point at GitHub, so the GitHub
# release is created from the tag (mirrored within seconds) when it's missing, under the same title and notes.
# It becomes GitHub's "latest" only once it has every file, so releases/latest/download links keep serving the previous
# release while other jobs still build, or when one fails. A prerelease or an older version never becomes latest.
#   attach.sh <tag> <file>...
#   env: GITHUB_SERVER_URL, GITHUB_REPOSITORY (set by Actions), FORGEJO_TOKEN (the job's token), GH_TOKEN (GitHub token
#        with repo scope), RELEASE_TITLE, RELEASE_NOTES (optional, for creating the GitHub release), RELEASE_FILES (every
#        file name of a full release, space-separated, when several jobs attach them; default: this call's files)
set -euo pipefail
tag=$1
shift
api=$GITHUB_SERVER_URL/api/v1/repos/$GITHUB_REPOSITORY/releases
auth="Authorization: token $FORGEJO_TOKEN"
release=$(curl -fsS -H "$auth" "$api/tags/$tag" | jq -ce '{id, prerelease}') || { echo "::error::No release $tag on $GITHUB_SERVER_URL"; exit 1; }
prerelease=$(jq .prerelease <<< "$release")
release=$(jq .id <<< "$release")
for file in "$@"; do
  name=$(basename "$file")
  for old in $(curl -fsS -H "$auth" "$api/$release/assets" | jq --arg name "$name" '.[] | select(.name == $name) | .id'); do
    curl -fsS -X DELETE -H "$auth" "$api/$release/assets/$old"
  done
  curl -fsS -H "$auth" -F "attachment=@$file" "$api/$release/assets?name=$name" > /dev/null
done

export GH_HOST=github.com
tries=0
until gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$tag" --silent 2> /dev/null; do
  ((++tries < 30)) || { echo "::error::$tag hasn't reached the GitHub mirror"; exit 1; }
  sleep 10
done
view() { gh release view "$tag" --repo "$GITHUB_REPOSITORY" --json isPrerelease,assets; }
# The last view: another job may have created it in between
view > /dev/null 2>&1 ||
  gh release create "$tag" --repo "$GITHUB_REPOSITORY" --verify-tag --title "${RELEASE_TITLE:-$tag}" --notes "${RELEASE_NOTES:-}" \
    --latest=false $([ "$prerelease" = true ] && echo --prerelease) ||
  view > /dev/null
gh release upload "$tag" "$@" --repo "$GITHUB_REPOSITORY" --clobber

github=$(view)
if [ "$prerelease" = true ] || [ "$(jq .isPrerelease <<< "$github")" = true ]; then
  echo "$tag is a prerelease: latest stays where it is"
  exit 0
fi
files=${RELEASE_FILES:-$(for file in "$@"; do basename "$file"; done)}
missing=$(jq -r --arg files "$files" '[$files | splits("\\s+") | select(. != "")] - [.assets[] | select(.state == "uploaded") | .name] | join(" ")' <<< "$github")
if [ -n "$missing" ]; then
  echo "::notice::$tag isn't the latest release on GitHub yet, it still needs: $missing"
  exit 0
fi
latest=$(gh release list --repo "$GITHUB_REPOSITORY" --limit 100 --json tagName,isLatest --jq '.[] | select(.isLatest) | .tagName')
if [ "$(printf '%s\n' "$latest" "$tag" | sort -V | tail -n 1)" = "$tag" ]; then
  gh release edit "$tag" --repo "$GITHUB_REPOSITORY" --latest
else
  echo "::notice::$latest is newer than $tag and stays the latest release on GitHub"
fi
