// This file is part of the Luau programming language and is licensed under MIT License; see LICENSE.txt for details
#pragma once

#include "Luau/Ast.h"
#include "Luau/Location.h"
#include "Luau/DenseHash.h"
#include "Luau/Common.h"

#include <vector>

namespace Luau
{

class Allocator
{
    struct Page;

public:
    struct Checkpoint
    {
        Page* page;
        size_t offset;
    };

    Allocator();
    Allocator(Allocator&&);

    Allocator& operator=(Allocator&&) = delete;

    ~Allocator();

    void* allocate(size_t size, size_t align = alignof(void*));

    Checkpoint saveCheckpoint() const
    {
        return {root, offset};
    }
    void restoreCheckpoint(Checkpoint cp);

    template<typename T, typename... Args>
    T* alloc(Args&&... args)
    {
        static_assert(std::is_trivially_destructible<T>::value, "Objects allocated with this allocator will never have their destructors run!");

        T* t = static_cast<T*>(allocate(sizeof(T), alignof(T)));
        new (t) T(std::forward<Args>(args)...);
        return t;
    }

private:
    struct Page
    {
        Page* next;

        alignas(8) char data[496];
    };
    static_assert(sizeof(Page) == 504, "Allocator::Page must fit within a 512 B TLSF heap block");

    Page* root;
    size_t offset;
};

} // namespace Luau
