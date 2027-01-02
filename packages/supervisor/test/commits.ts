/**
 * Lines of a shell script that make this many empty commits on the branch that is
 * checked out, each named by its number and the text. One Git process makes them
 * all: starting one for each takes longer than the rest of such a test.
 */
export const emptyCommits = (count: number, text: string) => `ref=$(git symbolic-ref HEAD)
  i=0
  while [ $i -lt ${String(count)} ]; do
    message="$i ${text}"
    printf 'commit %s\\ncommitter Test <test@localhost> %s +0000\\ndata %s\\n%s\\n' "$ref" "$((1700000000 + i))" "\${#message}" "$message"
    [ $i -eq 0 ] && printf 'from %s^0\\n' "$ref"
    i=$((i + 1))
  done | git fast-import --quiet`;
