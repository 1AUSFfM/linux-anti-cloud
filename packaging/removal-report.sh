# Removal report -- the body of the Arch post_remove and the RPM postun scriptlet (full
# erase only). The Makefile splices it into both, so it is written once.
#
# It DELETES NOTHING. Removing the tool is not decommissioning the shares: the
# matrix and shares.conf are the admin's, and Samba keeps serving them. This
# only says what was left and how to stop serving, if that was the intent.
#
# Kept to plain sh with no percent signs: RPM expands those in scriptlets.
matrix=/etc/samba/smb-matrix.toml
shares=/etc/samba/shares.conf
smbconf=/etc/samba/smb.conf
echo "cockpit-share-control removed. Nothing of yours was deleted or changed:"
for f in "$matrix" "$shares"; do
    [ -e "$f" ] && echo "  left in place: $f"
done
serving=no
if [ -f "$shares" ]; then
    if grep -q 'DECOMMISSIONED by smb-matrix-gen' "$shares"; then
        echo "  $shares is the decommissioned stub and defines no shares"
    else
        echo "  $shares defines $(grep -c '^[[:space:]]*\[' "$shares") share(s)"
        serving=yes
    fi
fi
if [ -f "$smbconf" ] &&
    grep -Eq "^[[:space:]]*include[[:space:]]*=[[:space:]]*$shares[[:space:]]*$" "$smbconf"; then
    echo "  $smbconf still includes $shares"
else
    echo "  $smbconf does not include $shares"
    serving=no
fi
if [ "$serving" = yes ]; then
    echo "Samba keeps serving those shares. If you meant to stop: reinstall, run"
    echo "  smb-matrix-gen --decommission"
    echo "and remove the package again. It archives the policy first and never"
    echo "deletes the matrix. Or remove the include line from $smbconf yourself."
fi
