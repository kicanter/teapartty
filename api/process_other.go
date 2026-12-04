//go:build !linux

package main

import "syscall"

// teaparttyd only runs on Linux, so local mode elsewhere only matters for building and unit tests.
func daemonProcessAttributes() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{}
}
