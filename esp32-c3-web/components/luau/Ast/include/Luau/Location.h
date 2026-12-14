// This file is part of the Luau programming language and is licensed under MIT License; see LICENSE.txt for details
#pragma once

#include <climits>
#include <stdint.h>

namespace Luau
{

struct Position
{
    uint16_t line, column;

    Position(unsigned int line, unsigned int column)
        : line(line >= UINT16_MAX ? uint16_t(UINT16_MAX - 1u) : uint16_t(line))
        , column(column >= UINT16_MAX ? uint16_t(UINT16_MAX - 1u) : uint16_t(column))
    {
    }

    static Position missing()
    {
        Position p(0, 0);
        p.line = UINT16_MAX;
        p.column = UINT16_MAX;
        return p;
    }

    bool operator==(const Position& rhs) const
    {
        return this->column == rhs.column && this->line == rhs.line;
    }

    bool operator!=(const Position& rhs) const
    {
        return !(*this == rhs);
    }
    bool operator<(const Position& rhs) const
    {
        if (line == rhs.line)
            return column < rhs.column;
        else
            return line < rhs.line;
    }
    bool operator>(const Position& rhs) const
    {
        if (line == rhs.line)
            return column > rhs.column;
        else
            return line > rhs.line;
    }
    bool operator<=(const Position& rhs) const
    {
        return *this == rhs || *this < rhs;
    }
    bool operator>=(const Position& rhs) const
    {
        return *this == rhs || *this > rhs;
    }

    void shift(const Position& start, const Position& oldEnd, const Position& newEnd);

    bool hasValue() const
    {
        return line != UINT16_MAX || column != UINT16_MAX;
    }
};

struct Location
{
    Position begin, end;

    Location()
        : begin(0, 0)
        , end(0, 0)
    {
    }

    Location(const Position& begin, const Position& end)
        : begin(begin)
        , end(end)
    {
    }

    Location(const Position& begin, unsigned int length)
        : begin(begin)
        , end(begin.line, unsigned(begin.column) + length)
    {
    }

    Location(const Location& begin, const Location& end)
        : begin(begin.begin)
        , end(end.end)
    {
    }

    bool operator==(const Location& rhs) const
    {
        return this->begin == rhs.begin && this->end == rhs.end;
    }
    bool operator!=(const Location& rhs) const
    {
        return !(*this == rhs);
    }

    bool encloses(const Location& l) const;
    bool overlaps(const Location& l) const;
    bool contains(const Position& p) const;
    bool containsClosed(const Position& p) const;
    void extend(const Location& other);
    void shift(const Position& start, const Position& oldEnd, const Position& newEnd);
};

} // namespace Luau
