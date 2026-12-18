#!/usr/bin/perl
# POSIX equivalent of codex.cs. Invoked as codex, like the daemon tests.
use strict;
use warnings;
use Fcntl ':flock';
use File::Temp 'tempfile';

if ($ARGV[0] eq "queue") {
    my ($file) = tempfile(DIR => "$ENV{CODEX_HOME}/inbox");
    $ARGV[1] =~ s/^--thread=// or die "missing thread";
    $ARGV[2] =~ s/^--message=// or die "missing message";
    print $file "$ARGV[1]\n$ARGV[2]";
    exit;
}
open(my $lock, "<", $ARGV[0]) or die $!;
flock($lock, LOCK_EX | LOCK_NB) or die $!;
while (<STDIN>) {
    chomp;
    my @command = split /\t/;
    local %ENV = %ENV;
    while (<STDIN>) {
        chomp;
        last unless length;
        my ($key, $value) = split /=/, $_, 2;
        $ENV{$key} = $value;
    }
    open(my $child, "|-", @command) or die $!;
    select((select($child), $| = 1)[0]);
    while (<STDIN>) {
        last if /^$/;
        print $child $_;
    }
    close($child) or die "MCP exited with $?";
}
